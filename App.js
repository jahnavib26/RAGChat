// App.js
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import {
  addToRag,
  chunkDocs,
  createRag,
  deserializeRag,
  queryRag,
  serializeRag,
} from './rag';

import chatData from './data/chatData';
import { askLLM } from './llm/askLLM'; // ⬅️ LLM client (stream + tools)

// ---------- SUPABASE: imports ----------
import { insertMessage, listMessages } from './repos/messages';
import {
  listSessions,
  deleteSession as remoteDeleteSession,
  upsertSession,
} from './repos/sessions';
import { signInWithEmail } from './utils/supabaseAuth';
import { supabase } from './utils/supabaseClient'; // <= used for notes/tags/reminders
// --------------------------------------

const PUBLIC_MODE = true; // 👈 no auth, always write to Supabase

const RAG_KEY = 'rag_index_v1';
const MSGS_KEY = 'chat_history_v1'; // legacy single-thread key (for migration)
const SESSIONS_KEY = 'chat_sessions_v1'; // [{id, title, messages, createdAt, updatedAt}]
const CURRENT_ID_KEY = 'chat_current_id_v1';

// ===== LLM toggles/limits =====
const USE_LLM = true; // flip to false to force TF-IDF fallback
const LLM_MAX_TURNS = 10; // last N dialog turns sent to the model
const RAG_TOP_K = 5; // how many local chunks to retrieve as context

/* ===========================
   Notes/Tags/Reminders helpers (inlined)
   =========================== */

// simple keyword → tag map
function extractTags(text) {
  const t = (text || '').toLowerCase();
  const tags = new Set();
  const map = [
    ['birthday', 'birthday'],
    ['anniversary', 'anniversary'],
    ['exam', 'exam'],
    ['test', 'exam'],
    ['study', 'study'],
    ['meeting', 'meeting'],
    ['coffee', 'coffee'],
    ['starbucks', 'starbucks'],
    ['wife', 'family'],
    ['husband', 'family'],
    ['mom', 'family'],
    ['dad', 'family'],
    ['friend', 'friends'],
  ];
  for (const [needle, tag] of map) if (t.includes(needle)) tags.add(tag);
  return [...tags];
}

// parse lightweight reminders (tomorrow / in X / on M/D[/Y] [at HH[:MM][am|pm]] / on Mon DD [,YYYY] [at ...])
function parseReminder(text, now = new Date()) {
  const raw = (text || '').trim();
  const lower = raw.toLowerCase();

  const looksLike = /\bremind me\b|\breminder\b/.test(lower);
  if (
    !looksLike &&
    !/\btomorrow\b|\bin \d+ (min|mins|minutes|hour|hours|day|days|week|weeks)\b|\bon \d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\bon (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*\d{1,2}/.test(
      lower
    )
  ) {
    return null;
  }

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let title = raw.replace(/^remind me (to|that)?\s*/i, '').trim();
  if (!title) title = raw;

  const base = new Date(now);
  let when = null;
  const applyTime = (d, hh = 9, mm = 0) => {
    d.setHours(hh, mm, 0, 0);
    return d;
  };

  // "tomorrow" [at HH[:MM][am|pm]]
  if (/\btomorrow\b/.test(lower)) {
    const d = new Date(base);
    d.setDate(d.getDate() + 1);
    const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
    if (t) {
      let hh = parseInt(t[1], 10),
        mm = t[2] ? parseInt(t[2], 10) : 0;
      const ap = t[3];
      if (ap) {
        if (ap === 'pm' && hh < 12) hh += 12;
        if (ap === 'am' && hh === 12) hh = 0;
      }
      when = applyTime(d, hh, mm);
    } else when = applyTime(d, 9, 0);
  }

  // "in X minutes/hours/days/weeks"
  if (!when) {
    const r = lower.match(/\bin\s*(\d+)\s*(minutes?|mins?|hours?|days?|weeks?)\b/);
    if (r) {
      const n = parseInt(r[1], 10);
      const unit = r[2];
      const d = new Date(base);
      if (/min/.test(unit)) d.setMinutes(d.getMinutes() + n);
      else if (/hour/.test(unit)) d.setHours(d.getHours() + n);
      else if (/day/.test(unit)) d.setDate(d.getDate() + n);
      else if (/week/.test(unit)) d.setDate(d.getDate() + 7 * n);
      when = d;
    }
  }

  // "on 09/15[/2025]" [at ...]
  if (!when) {
    const md = lower.match(/\bon\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
    if (md) {
      const mm = parseInt(md[1], 10) - 1;
      const dd = parseInt(md[2], 10);
      const yyyy = md[3]
        ? parseInt(md[3], 10) < 100
          ? 2000 + parseInt(md[3], 10)
          : parseInt(md[3], 10)
        : base.getFullYear();
      const d = new Date(yyyy, mm, dd);
      const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
      if (t) {
        let hh = parseInt(t[1], 10),
          mn = t[2] ? parseInt(t[2], 10) : 0;
        const ap = t[3];
        if (ap) {
          if (ap === 'pm' && hh < 12) hh += 12;
          if (ap === 'am' && hh === 12) hh = 0;
        }
        when = applyTime(d, hh, mn);
      } else when = applyTime(d, 9, 0);
    }
  }

  // "on Sep 10[, 2025]" [at ...]
  if (!when) {
    const mon = lower.match(
      /\bon\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*(\d{1,2})(?:,\s*(\d{4}))?/
    );
    if (mon) {
      const map = {
        jan: 0,
        feb: 1,
        mar: 2,
        apr: 3,
        may: 4,
        jun: 5,
        jul: 6,
        aug: 7,
        sep: 8,
        oct: 9,
        nov: 10,
        dec: 11,
      };
      const mm = map[mon[1]];
      const dd = parseInt(mon[2], 10);
      const yyyy = mon[3] ? parseInt(mon[3], 10) : base.getFullYear();
      const d = new Date(yyyy, mm, dd);
      const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
      if (t) {
        let hh = parseInt(t[1], 10),
          mn = t[2] ? parseInt(t[2], 10) : 0;
        const ap = t[3];
        if (ap) {
          if (ap === 'pm' && hh < 12) hh += 12;
          if (ap === 'am' && hh === 12) hh = 0;
        }
        when = applyTime(d, hh, mn);
      } else when = applyTime(d, 9, 0);
    }
  }

  if (!when) return null;

  // clean title a bit
  title = title
    .replace(
      /\b(remind me|tomorrow|in \d+ (min|mins|minutes|hours|days|weeks)|on \d{1,2}\/\d{1,2}(?:\/\d{2,4})?|on (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*\d{1,2}(?:,\s*\d{4})?|\bat\s*\d{1,2}(?::\d{2})?\s*(am|pm)?)\b/gi,
      ''
    )
    .trim();
  if (!title) title = 'Reminder';

  return { title, dueAt: when, timezone: tz };
}

// Supabase helpers (inline)
async function insertNote({ text, source = 'manual' }) {
  const { data, error } = await supabase
    .from('notes')
    .insert({ text, source })
    .select()
    .single();
  if (error) throw error;
  return data;
}
async function upsertTag(name) {
  const { data, error } = await supabase
    .from('tags')
    .upsert({ name }, { onConflict: 'name' }) // ✅ ensure we get/keep one row per name
    .select()
    .single();
  if (error) throw error;
  return data;
}
async function linkNoteTag(note_id, tag_id) {
  const { error } = await supabase.from('note_tags').insert({ note_id, tag_id });
  if (error && !String(error.message).includes('duplicate')) throw error;
}
async function insertReminder({ note_id, title, due_at, timezone }) {
  const { data, error } = await supabase
    .from('reminders')
    .insert({ note_id, title, due_at, timezone })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// notifications helper
async function scheduleLocalReminder({ id, title, body, dueAt }) {
  try {
    await Notifications.scheduleNotificationAsync({
      content: { title: title || 'Reminder', body: body || '', data: { reminderId: id } },
      trigger: new Date(dueAt),
    });
  } catch (e) {
    console.warn('scheduleLocalReminder failed', e);
  }
}

// ---------- ensure a stable remote session id for each send ----------
async function ensureRemoteSessionId({ currentId, sessions, upsertSession }) {
  const looksUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (looksUuid.test(String(currentId))) return currentId;

  const localTitle = sessions.find((s) => s.id === currentId)?.title || 'Chat';
  const created = await upsertSession({ title: localTitle });
  return created.id; // return UUID immediately
}

export default function App() {
  const [ragIndex, setRagIndex] = useState(null);

  // multi-session state
  const [sessions, setSessions] = useState([]); // array of sessions
  const [currentId, setCurrentId] = useState(null); // active session id
  const [messages, setMessages] = useState([]); // convenience: active session messages

  // ui state
  const [input, setInput] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const [loading, setLoading] = useState(true);

  // modals
  const [addOpen, setAddOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);

  const scrollRef = useRef(null);

  // ---------- SUPABASE: auth state ----------
  const [user, setUser] = useState(null);
  const [authEmail, setAuthEmail] = useState('');
  const [authOpen, setAuthOpen] = useState(false);
  // ------------------------------------------

  // ===== init =====
  useEffect(() => {
    (async () => {
      try {
        // RAG index
        const savedIndex = await AsyncStorage.getItem(RAG_KEY);
        if (savedIndex) {
          const ix = deserializeRag(JSON.parse(savedIndex));
          setRagIndex(ix);
        } else {
          const chunks = chunkDocs(chatData, {
            chunkTokens: 500,
            overlapTokens: 80,
            fields: ['question', 'answer', 'text'],
          });
          const ix = createRag(chunks);
          setRagIndex(ix);
          await AsyncStorage.setItem(RAG_KEY, JSON.stringify(serializeRag(ix)));
        }

        // Sessions (with migration from old single-thread if present)
        const [savedSessions, savedCurrentId, legacyMsgs] = await Promise.all([
          AsyncStorage.getItem(SESSIONS_KEY),
          AsyncStorage.getItem(CURRENT_ID_KEY),
          AsyncStorage.getItem(MSGS_KEY),
        ]);

        if (savedSessions) {
          const arr = JSON.parse(savedSessions);
          setSessions(arr);
          if (savedCurrentId && arr.find((s) => s.id === savedCurrentId)) {
            setCurrentId(savedCurrentId);
            setMessages(arr.find((s) => s.id === savedCurrentId).messages || []);
          } else {
            setCurrentId(arr[0]?.id);
            setMessages(arr[0]?.messages || []);
          }
        } else if (legacyMsgs) {
          // migrate legacy single chat into sessions
          const legacy = JSON.parse(legacyMsgs);
          const firstUser = (legacy.find((m) => m.sender === 'user')?.text || '').trim();
          const session = makeSession(firstUser || 'Imported chat', legacy);
          const arr = [session];
          setSessions(arr);
          setCurrentId(session.id);
          setMessages(session.messages);
          await AsyncStorage.multiSet([
            [SESSIONS_KEY, JSON.stringify(arr)],
            [CURRENT_ID_KEY, session.id],
          ]);
          await AsyncStorage.removeItem(MSGS_KEY).catch(() => {});
        } else {
          // create a fresh session (local first)
          const session = makeSession('New chat', [welcomeMessage()]);
          setSessions([session]);
          setCurrentId(session.id);
          setMessages(session.messages);
          await AsyncStorage.multiSet([
            [SESSIONS_KEY, JSON.stringify([session])],
            [CURRENT_ID_KEY, session.id],
          ]);

          // and create remotely if signed in
          if (user) {
            try {
              const remote = await upsertSession({ title: session.title });
              setSessions((prev) =>
                prev.map((s) => (s.id === session.id ? { ...s, id: remote.id } : s))
              );
              setCurrentId(remote.id);
              await AsyncStorage.multiSet([
                [SESSIONS_KEY, JSON.stringify([{ ...session, id: remote.id }])],
                [CURRENT_ID_KEY, remote.id],
              ]);
            } catch (e) {
              console.warn('Remote session create failed', e);
            }
          }
        }
      } catch (e) {
        console.warn('Init error:', e);
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Notifications: ask permission & behavior
  useEffect(() => {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
    });
    (async () => {
      if (!Device.isDevice) return;
      const { status } = await Notifications.getPermissionsAsync();
      if (status !== 'granted') await Notifications.requestPermissionsAsync();
    })();
  }, []);

  // ---------- SUPABASE: Auth bootstrap ----------
  useEffect(() => {
    if (PUBLIC_MODE) {
      setUser({ id: 'public' }); // pretend we’re logged in
      setAuthOpen(false);
      return;
    }
  }, []);
  // ---------------------------------------------

  // ---------- SUPABASE: hydrate remote -> local when user appears ----------
  useEffect(() => {
    if (!user) return;

    (async () => {
      try {
        const remote = await listSessions();
        if (!remote.length) {
          if (sessions.length) {
            for (const s of sessions) {
              const r = await upsertSession({ title: s.title });
              for (const m of s.messages || []) {
                await insertMessage({
                  session_id: r.id,
                  role: m.sender === 'user' ? 'user' : 'assistant',
                  content: m.text,
                  created_at: new Date(m.timestamp).toISOString(),
                });
              }
            }
          }
          return;
        }

        const rebuilt = [];
        for (const r of remote) {
          const msgs = await listMessages(r.id);
          rebuilt.push({
            id: r.id,
            title: r.title || 'Chat',
            createdAt: new Date(r.created_at).getTime(),
            updatedAt: new Date(r.updated_at).getTime(),
            messages: (msgs || []).map((mm) => ({
              id: `m-${mm.id}`,
              sender: mm.role === 'user' ? 'user' : 'bot',
              text: mm.content,
              timestamp: new Date(mm.created_at).getTime(),
            })),
          });
        }
        setSessions(rebuilt);
        const first = rebuilt[0];
        if (first) {
          setCurrentId(first.id);
          setMessages(first.messages);
          await AsyncStorage.multiSet([
            [SESSIONS_KEY, JSON.stringify(rebuilt)],
            [CURRENT_ID_KEY, first.id],
          ]);
        }
      } catch (e) {
        console.warn('Supabase hydrate failed', e);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);
  // -----------------------------------------------------------------------

  // keep sessions in sync when messages change
  useEffect(() => {
    if (!currentId) return;
    setSessions((prev) => {
      const next = prev.map((s) =>
        s.id === currentId
          ? {
              ...s,
              messages,
              updatedAt: Date.now(),
              title: s.title || deriveTitleFromMessages(messages) || 'Chat',
            }
          : s
      );
      AsyncStorage.setItem(SESSIONS_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  }, [messages, currentId]);

  // persist currentId
  useEffect(() => {
    if (currentId) AsyncStorage.setItem(CURRENT_ID_KEY, currentId).catch(() => {});
  }, [currentId]);

  // auto scroll on new content
  useEffect(() => {
    if (!scrollRef.current) return;
    setTimeout(() => scrollRef.current.scrollToEnd({ animated: true }), 50);
  }, [messages, isThinking]);

  const canSend = useMemo(
    () => input.trim().length > 0 && !isThinking,
    [input, isThinking]
  );

  // ===== chat send =====
  const sendMessage = async (text) => {
    if (!ragIndex || !currentId) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    // Inline reminder from chat (optional but handy)
    const maybeReminder = parseReminder(trimmed);

    const userMsg = {
      id: `m-${Date.now()}-u`,
      sender: 'user',
      text: trimmed,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setIsThinking(true);

    // 🔹 Resolve a stable remote session id ONCE for this send
    let sid = null;
    if (user) {
      try {
        sid = await ensureRemoteSessionId({ currentId, sessions, upsertSession });
        // best-effort align local state to the remote UUID so future writes are simpler
        if (sid !== currentId) {
          setCurrentId(sid);
          setSessions((prev) =>
            prev.map((s) => (s.id === currentId ? { ...s, id: sid } : s))
          );
          AsyncStorage.multiSet([
            [
              SESSIONS_KEY,
              JSON.stringify(
                sessions.map((s) => (s.id === currentId ? { ...s, id: sid } : s))
              ),
            ],
            [CURRENT_ID_KEY, sid],
          ]).catch(() => {});
        }
        await insertMessage({
          session_id: sid,
          role: 'user',
          content: trimmed,
          created_at: new Date(userMsg.timestamp).toISOString(),
        });
      } catch (e) {
        console.warn('insert user msg failed', e);
      }
    }

    // If it's a reminder, create note + reminder and schedule notification
    if (maybeReminder) {
      try {
        const noteRow = await insertNote({ text: trimmed, source: 'chat' });
        const rem = await insertReminder({
          note_id: noteRow?.id || null,
          title: maybeReminder.title,
          due_at: maybeReminder.dueAt.toISOString(),
          timezone: maybeReminder.timezone,
        });
        await scheduleLocalReminder({
          id: rem?.id || `local-${Date.now()}`,
          title: maybeReminder.title,
          body: trimmed,
          dueAt: maybeReminder.dueAt,
        });
        setMessages((prev) => [
          ...prev,
          {
            id: `m-${Date.now()}-rem2`,
            sender: 'bot',
            text: `Okay! I’ll remind you: “${maybeReminder.title}” at ${maybeReminder.dueAt.toLocaleString([], {
              hour: 'numeric',
              minute: '2-digit',
            })} (${maybeReminder.timezone}).`,
            timestamp: Date.now(),
          },
        ]);
      } catch (e) {
        console.warn('chat reminder failed:', e?.message || e);
      }
    }

    // ===== LLM + streaming (with TF-IDF fallback) =====
    setTimeout(async () => {
      // Build quick suggestions from local RAG (fast)
      const ragResults = queryRag(ragIndex, trimmed, RAG_TOP_K);
      const suggSet = new Set();
      for (const r of ragResults) {
        const s = r.doc?.question || (r.doc?.text || '').split('\n')[0].slice(0, 80);
        if (s && s.toLowerCase() !== trimmed.toLowerCase()) suggSet.add(s);
        if (suggSet.size >= 4) break;
      }
      const suggestions = Array.from(suggSet);

      // Placeholder assistant bubble for streaming
      const streamingId = `m-${Date.now()}-b`;
      setMessages((prev) => [
        ...prev,
        { id: streamingId, sender: 'bot', text: '', timestamp: Date.now(), suggestions },
      ]);

      let finalText = '';
      try {
        if (USE_LLM) {
          const contextDocs = buildRagContext(ragIndex, trimmed, RAG_TOP_K);
          const historyForLLM = buildHistoryForLLM([...messages, { sender: 'user', text: trimmed }]);

          // Tools bound to this component (updates RAG + Supabase)
          const boundSaveNote = async ({ text }) => {
            let noteRow = null;
            try {
              noteRow = await insertNote({ text, source: 'llm' });
            } catch {}
            try {
              const tags = extractTags(text);
              if (noteRow && tags.length) {
                for (const name of tags) {
                  const tag = await upsertTag(name);
                  await linkNoteTag(noteRow.id, tag.id);
                }
              }
            } catch {}
            const newDoc = { id: `note_${Date.now()}`, source: 'Notes / LLM', text };
            const chunks = chunkDocs([newDoc], {
              chunkTokens: 500,
              overlapTokens: 80,
              fields: ['text'],
            });
            const updated = addToRag(ragIndex, chunks);
            setRagIndex(updated);
            await AsyncStorage.setItem(RAG_KEY, JSON.stringify(serializeRag(updated)));
            return { ok: true, note_id: noteRow?.id || null };
          };

          const boundCreateReminder = async ({ title, due_at, note_id }) => {
            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
            let rem = null;
            try {
              rem = await insertReminder({
                note_id: note_id || null,
                title,
                due_at,
                timezone: tz,
              });
            } catch {}
            try {
              await Notifications.scheduleNotificationAsync({
                content: { title, body: title, data: { reminderId: rem?.id || `local-${Date.now()}` } },
                trigger: new Date(due_at),
              });
            } catch {}
            return { ok: true, reminder_id: rem?.id || null };
          };

          finalText = await askLLM({
            history: historyForLLM,
            contextDocs,
            toolkit: { save_note: boundSaveNote, create_reminder: boundCreateReminder },
            onToken: (delta) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === streamingId ? { ...m, text: (m.text || '') + delta } : m))
              );
            },
          });
        } else {
          throw new Error('LLM disabled');
        }
      } catch (e) {
        console.warn('LLM failed, falling back to TF-IDF:', e?.message || e);
        const candidate = ragResults.find((r) => isGoodAnswerDoc(r.doc, trimmed)) || ragResults[0];
        finalText = "I'm not confident I have that yet. Try rephrasing or add a note.";
        if (candidate && candidate.score > 0.1) {
          finalText = candidate.doc.answer || candidate.doc.text || finalText;
        }
        setMessages((prev) => prev.map((m) => (m.id === streamingId ? { ...m, text: finalText } : m)));
      }

      setIsThinking(false);

      // Persist assistant message in Supabase using the same stable sid
      if (user && sid) {
        try {
          await insertMessage({
            session_id: sid,
            role: 'assistant',
            content: finalText,
            created_at: new Date().toISOString(),
          });
        } catch (e) {
          console.warn('insert bot msg failed', e);
        }
      }
    }, 150);
  };

  const handleSend = () => sendMessage(input);
  const handleSuggestionPress = (s) => s && sendMessage(s);

  // ===== Add Note =====
  const closeAdd = () => setAddOpen(false);
  const confirmAdd = async () => {
    const text = noteText.trim();
    if (!text || !ragIndex) {
      closeAdd();
      return;
    }

    // 1) Save to Supabase notes (best effort)
    let noteRow = null;
    try {
      noteRow = await insertNote({ text, source: 'manual' });
    } catch (e) {
      console.warn('insertNote failed (offline ok):', e?.message || e);
    }

    // 2) Rule-based tags -> tags + note_tags
    try {
      const tags = extractTags(text);
      if (noteRow && tags.length) {
        for (const name of tags) {
          const tag = await upsertTag(name);
          await linkNoteTag(noteRow.id, tag.id);
        }
      }
    } catch (e) {
      console.warn('tagging failed:', e?.message || e);
    }

    // 3) Reminder parsing
    try {
      const r = parseReminder(text);
      if (r) {
        let rem = null;
        try {
          rem = await insertReminder({
            note_id: noteRow?.id || null,
            title: r.title,
            due_at: r.dueAt.toISOString(),
            timezone: r.timezone,
          });
        } catch (e) {
          console.warn('insertReminder failed:', e?.message || e);
        }
        await scheduleLocalReminder({
          id: rem?.id || `local-${Date.now()}`,
          title: r.title,
          body: text.length > 90 ? text.slice(0, 90) + '…' : text,
          dueAt: r.dueAt,
        });

        const whenStr = r.dueAt.toLocaleString([], { hour: 'numeric', minute: '2-digit' });
        setMessages((prev) => [
          ...prev,
          {
            id: `m-${Date.now()}-rem`,
            sender: 'bot',
            text: `Reminder set for ${whenStr} (${r.timezone}).`,
            timestamp: Date.now(),
          },
        ]);
      }
    } catch (e) {
      console.warn('reminder parse/schedule failed:', e?.message || e);
    }

    // 4) Add to local RAG immediately
    const newDoc = { id: `note_${Date.now()}`, source: 'Notes / Added', text };
    const chunks = chunkDocs([newDoc], { chunkTokens: 500, overlapTokens: 80, fields: ['text'] });
    const updated = addToRag(ragIndex, chunks);
    setRagIndex(updated);
    await AsyncStorage.setItem(RAG_KEY, JSON.stringify(serializeRag(updated)));

    // 5) UX
    const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    setMessages((prev) => [
      ...prev,
      {
        id: `m-${Date.now()}-sys`,
        sender: 'bot',
        text: `Added a new note:\n“${preview}”`,
        timestamp: Date.now(),
      },
    ]);
    closeAdd();
    setNoteText('');
  };

  // ===== Learn then New Chat =====
  const extractMemoryFacts = (msgs) => {
    const facts = [];
    const positive = [
      /\bi (like|love|prefer|usually|always|avoid|hate|use|need|want)\b/i,
      /\bmy (favorite|usual|default|birthday|schedule|availability|diet)\b/i,
      /\bi (work out|workout|exercise|read|wake up|sleep)\b/i,
      /\b(coffee|grocer|food|diet|meeting|calendar|email|task|priority|phone|remind)\b/i,
    ];
    for (const m of msgs) {
      if (m.sender !== 'user') continue;
      const t = (m.text || '').trim();
      if (!t) continue;
      if (t.includes('?')) continue;
      const declar = /[.!]$/.test(t) || t.split(/\s+/).length <= 18;
      const hits = positive.some((re) => re.test(t));
      if (declar && hits) facts.push(t);
    }
    return facts;
  };

  const commitSessionToMemory = async () => {
    if (!ragIndex) return false;
    const curr = sessions.find((s) => s.id === currentId);
    if (!curr) return false;
    const facts = extractMemoryFacts(curr.messages || []);
    if (!facts.length) return false;

    const text = facts.join('\n');
    const memDoc = { id: `mem_${Date.now()}`, source: `Memory / ${new Date().toLocaleString()}`, text };
    const chunks = chunkDocs([memDoc], { chunkTokens: 500, overlapTokens: 80, fields: ['text'] });
    const updated = addToRag(ragIndex, chunks);
    setRagIndex(updated);
    await AsyncStorage.setItem(RAG_KEY, JSON.stringify(serializeRag(updated)));
    return true;
  };

  const startNewChat = async () => {
    setIsThinking(false);
    await commitSessionToMemory();
    const session = makeSession('New chat', [welcomeMessage()]);
    setSessions((prev) => {
      const next = [session, ...prev];
      AsyncStorage.setItem(SESSIONS_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
    setCurrentId(session.id);
    setMessages(session.messages);
  };

  // ===== History UI =====
  const openHistory = () => setHistoryOpen(true);
  const closeHistory = () => setHistoryOpen(false);
  const switchSession = (id) => {
    const s = sessions.find((x) => x.id === id);
    if (!s) return;
    setCurrentId(id);
    setMessages(s.messages || []);
    closeHistory();
  };
  const deleteSession = (id) => {
    Alert.alert('Delete chat?', 'This will remove the chat from your device.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          setSessions((prev) => {
            const next = prev.filter((s) => s.id !== id);
            if (id === currentId) {
              const fallback = next[0] || makeSession('New chat', [welcomeMessage()]);
              setCurrentId(fallback.id);
              setMessages(fallback.messages);
              if (!next.length) next.push(fallback);
            }
            AsyncStorage.setItem(SESSIONS_KEY, JSON.stringify(next)).catch(() => {});
            return next;
          });
          if (user && /^[0-9a-f-]{36}$/i.test(String(id))) {
            try {
              await remoteDeleteSession(id);
            } catch (e) {
              console.warn('remote delete failed', e);
            }
          }
        },
      },
    ]);
  };

  if (loading || !ragIndex || !currentId) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={[styles.container, styles.center]}>
          <ActivityIndicator size="large" />
          <Text style={{ color: 'white', marginTop: 10 }}>Loading…</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        behavior={Platform.select({ ios: 'padding', android: undefined })}
        style={styles.container}
      >
        <View style={styles.header}>
          <View>
            <Text style={styles.headerTitle}>
              {sessions.find((s) => s.id === currentId)?.title || 'Chat'}
            </Text>
          </View>

          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TouchableOpacity
              onPress={openHistory}
              style={[styles.smallBtn, { backgroundColor: '#475569' }]}
            >
              <Text style={styles.smallBtnLabel}>History</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={startNewChat}
              style={[styles.smallBtn, { backgroundColor: '#64748B' }]}
            >
              <Text style={styles.smallBtnLabel}>New Chat</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                setNoteText('');
                setAddOpen(true);
              }}
              style={[styles.smallBtn, { backgroundColor: '#22C55E' }]}
            >
              <Text style={styles.smallBtnLabel}>+ Add Note</Text>
            </TouchableOpacity>
          </View>
        </View>

        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {messages.map((msg) => {
            const mine = msg.sender === 'user';
            return (
              <View key={msg.id} style={[styles.row, mine ? styles.rowRight : styles.rowLeft]}>
                <View style={[styles.avatar, mine ? styles.avatarUser : styles.avatarBot]}>
                  <Text style={styles.avatarText}>{mine ? 'U' : 'A'}</Text>
                </View>
                <View style={[styles.bubble, mine ? styles.bubbleUser : styles.bubbleBot]}>
                  <Text style={[styles.msgText, mine ? styles.msgTextUser : styles.msgTextBot]}>
                    {msg.text}
                  </Text>
                  <Text style={styles.timestamp}>
                    {new Date(msg.timestamp).toLocaleTimeString([], {
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </Text>

                  {!mine && Array.isArray(msg.suggestions) && msg.suggestions.length > 0 && (
                    <View style={styles.suggestionsWrap}>
                      {msg.suggestions.map((s, idx) => (
                        <TouchableOpacity
                          key={`${msg.id}-sugg-${idx}`}
                          onPress={() => handleSuggestionPress(s)}
                          style={styles.suggestionChip}
                        >
                          <Text style={styles.suggestionText}>{s}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </View>
              </View>
            );
          })}

          {isThinking && (
            <View style={[styles.row, styles.rowLeft]}>
              <View style={[styles.avatar, styles.avatarBot]}>
                <Text style={styles.avatarText}>A</Text>
              </View>
              <View style={[styles.bubble, styles.bubbleBot]}>
                <Text style={styles.msgTextBot}>Thinking…</Text>
              </View>
            </View>
          )}
        </ScrollView>

        <View style={styles.inputBar}>
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder="Ask me anything…"
            placeholderTextColor="#000000"
            autoCapitalize="sentences"
            autoCorrect
            multiline
          />
          <TouchableOpacity
            onPress={handleSend}
            style={[styles.sendBtn, !canSend && styles.sendBtnDisabled]}
            disabled={!canSend}
          >
            <Text style={styles.sendBtnLabel}>Send</Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>

      {/* Add Note Modal */}
      <Modal visible={addOpen} animationType="slide" transparent onRequestClose={() => setAddOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Add a note</Text>
            <TextInput
              style={styles.modalInput}
              value={noteText}
              onChangeText={setNoteText}
              placeholder="Type something you want me to remember…"
              placeholderTextColor="#94A3B8"
              multiline
            />
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
              <TouchableOpacity
                onPress={() => setAddOpen(false)}
                style={[styles.modalBtn, { backgroundColor: '#6B7280' }]}
              >
                <Text style={styles.modalBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={confirmAdd}
                style={[styles.modalBtn, { backgroundColor: '#22C55E' }]}
              >
                <Text style={styles.modalBtnText}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* History Modal */}
      <Modal visible={historyOpen} animationType="fade" transparent onRequestClose={() => setHistoryOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Chat history</Text>
            {sessions.length === 0 && <Text style={{ color: 'white' }}>No chats yet.</Text>}
            {sessions.map((s) => (
              <View key={s.id} style={styles.sessionRow}>
                <TouchableOpacity style={{ flex: 1 }} onPress={() => switchSession(s.id)}>
                  <Text style={{ color: 'white', fontWeight: '700' }} numberOfLines={1}>
                    {s.title || 'Chat'}
                  </Text>
                  <Text style={{ color: '#94A3B8', fontSize: 12 }}>
                    {new Date(s.updatedAt || s.createdAt).toLocaleString()}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => deleteSession(s.id)}
                  style={[styles.smallBtn, { backgroundColor: '#EF4444' }]}
                >
                  <Text style={styles.smallBtnLabel}>Delete</Text>
                </TouchableOpacity>
              </View>
            ))}
            <View style={{ marginTop: 8 }}>
              <TouchableOpacity
                onPress={() => setHistoryOpen(false)}
                style={[styles.modalBtn, { backgroundColor: '#3B82F6' }]}
              >
                <Text style={styles.modalBtnText}>Close</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ---------- SUPABASE: Auth Modal (magic link; hidden in PUBLIC_MODE) ---------- */}
      <Modal visible={authOpen && !user} transparent animationType="slide" onRequestClose={() => setAuthOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Sign in</Text>
            <TextInput
              placeholder="you@example.com"
              placeholderTextColor="#94A3B8"
              style={styles.modalInput}
              value={authEmail}
              onChangeText={setAuthEmail}
              keyboardType="email-address"
              autoCapitalize="none"
            />
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
              <TouchableOpacity
                onPress={async () => {
                  try {
                    const email = authEmail.trim();
                    if (!email) return Alert.alert('Email required', 'Please enter your email.');
                    await signInWithEmail(email);
                    Alert.alert('Check your email', 'We sent you a magic link.');
                    setAuthOpen(false);
                  } catch (e) {
                    Alert.alert('Sign-in error', String(e?.message || e));
                  }
                }}
                style={[styles.modalBtn, { backgroundColor: '#3B82F6' }]}
              >
                <Text style={styles.modalBtnText}>Send Magic Link</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setAuthOpen(false)}
                style={[styles.modalBtn, { backgroundColor: '#6B7280' }]}
              >
                <Text style={styles.modalBtnText}>Not now</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      {/* ------------------------------------------------------- */}
    </SafeAreaView>
  );
}

// ---- helpers ----
function makeSession(title, messages) {
  const id = `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ts = Date.now();
  return { id, title: title || 'Chat', messages: messages || [], createdAt: ts, updatedAt: ts };
}
function welcomeMessage() {
  return {
    id: 'm-welcome',
    sender: 'bot',
    text: 'New chat started. I’ll remember useful facts from past chats (not questions).',
    timestamp: Date.now(),
  };
}
function deriveTitleFromMessages(msgs = []) {
  const firstUser = msgs.find((m) => m.sender === 'user')?.text?.trim();
  if (!firstUser) return 'Chat';
  return firstUser.length > 40 ? `${firstUser.slice(0, 40)}…` : firstUser;
}
function isGoodAnswerDoc(doc, userQuery) {
  const a = (doc.answer || '').trim();
  const t = (doc.text || '').trim();
  if (a) return true; // has an explicit answer
  if (!t) return false;
  const lines = t.split('\n').map((s) => s.trim()).filter(Boolean);
  const qLines = lines.filter(
    (l) =>
      /\?$/.test(l) ||
      /^(what|when|where|who|why|how|do|does|did|is|are|can|should|could)\b/i.test(l)
  );
  if (lines.length && qLines.length / lines.length >= 0.5) return false;
  if (/\?$/.test(t) && t.length < 120) return false;
  if (t.toLowerCase() === (userQuery || '').toLowerCase()) return false;
  return true;
}
// Build compact chat history for the model
function buildHistoryForLLM(msgs = []) {
  return msgs
    .filter((m) => m.sender === 'user' || m.sender === 'bot')
    .slice(-LLM_MAX_TURNS)
    .map((m) => ({
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: String(m.text || '').slice(0, 4000),
    }));
}
// Turn local RAG hits into a context block
function buildRagContext(ragIndex, userText, k = RAG_TOP_K) {
  const results = queryRag(ragIndex, userText, k) || [];
  return results.map((r) => ({
    id: r.doc?.id,
    source: r.doc?.source || 'local',
    text: r.doc?.answer || r.doc?.text || '',
    score: r.score,
  }));
}

const styles = StyleSheet.create({
  // App shell
  safe: { flex: 1, backgroundColor: '#FFFFFF' },
  container: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center' },

  // Header
  header: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#E5E7EB',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerTitle: { color: '#0F172A', fontSize: 18, fontWeight: '700' },
  headerSub: { color: '#475569', marginTop: 2, fontSize: 12 },

  smallBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10 },
  smallBtnLabel: { color: 'white', fontWeight: '700', fontSize: 12 },

  // Scroll area
  scroll: { flex: 1, backgroundColor: '#FFFFFF' },
  scrollContent: { padding: 12, paddingBottom: 120 },

  // Message rows
  row: { flexDirection: 'row', marginBottom: 10, gap: 8, alignItems: 'flex-end' },
  rowLeft: { justifyContent: 'flex-start' },
  rowRight: { justifyContent: 'flex-start', flexDirection: 'row-reverse' },

  // Avatars (blue tones)
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarUser: { backgroundColor: '#1D4ED8' }, // blue-700
  avatarBot: { backgroundColor: '#60A5FA' }, // blue-400
  avatarText: { color: 'white', fontWeight: '700' },

  // Chat bubbles
  bubble: {
    maxWidth: '82%',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  bubbleUser: { backgroundColor: '#2563EB' }, // blue-600
  bubbleBot: { backgroundColor: '#DBEAFE' }, // blue-100

  // Text colors
  msgText: { fontSize: 16, lineHeight: 22 },
  msgTextUser: { color: 'white' },
  msgTextBot: { color: '#0F172A' },

  timestamp: { fontSize: 11, marginTop: 4, color: '#64748B' },

  // Suggestions (light blue chips)
  suggestionsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  suggestionChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: '#EFF6FF', // blue-50
    borderRadius: 999,
  },
  suggestionText: { fontSize: 12, color: '#1E3A8A' }, // blue-900

  // Input bar (light)
  inputBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: '#FFFFFF',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#E5E7EB',
    flexDirection: 'row',
    gap: 8,
  },
  input: {
    flex: 1,
    maxHeight: 120,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#F3F4F6', // gray-100
    borderRadius: 12,
    color: '#0F172A',
    fontSize: 16,
  },
  sendBtn: {
    alignSelf: 'flex-end',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: '#2563EB',
  },
  sendBtnDisabled: { opacity: 0.5 },
  sendBtnLabel: { color: 'white', fontWeight: '700' },

  // Modal (light)
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    width: '100%',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#E5E7EB',
  },
  modalTitle: { color: '#0F172A', fontSize: 16, fontWeight: '700', marginBottom: 8 },
  modalInput: {
    minHeight: 50,
    backgroundColor: '#F3F4F6',
    color: '#0F172A',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    textAlignVertical: 'top',
  },
  modalBtn: { flex: 1, paddingVertical: 10, borderRadius: 10, alignItems: 'center' },
  modalBtnText: { color: 'white', fontWeight: '700' },

  sessionRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
});
