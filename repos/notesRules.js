// utils/notesRules.js

// Very simple keyword->tag
export function extractTags(text) {
  const t = text.toLowerCase();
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
    ['mom', 'family'], ['dad', 'family'], ['friend', 'friends'],
  ];
  for (const [needle, tag] of map) if (t.includes(needle)) tags.add(tag);
  return [...tags];
}

// Parse "remind me ..." / "... tomorrow" / "in X" / "on <date> at <time>"
export function parseReminder(text, now = new Date()) {
  const raw = text.trim();
  const lower = raw.toLowerCase();

  // Only try hard if it looks like a reminder
  const looksLike = /\bremind me\b|\breminder\b/.test(lower);
  if (!looksLike && !/\btomorrow\b|\bin \d+ (min|mins|minutes|hour|hours|day|days|week|weeks)\b|\bon \d{1,2}\/\d{1,2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/.test(lower)) {
    return null;
  }

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let title = raw.replace(/^remind me (to|that)?\s*/i, '').trim();
  if (!title) title = raw;

  const base = new Date(now);
  let when = null;

  // time helper
  const applyTime = (d, hh = 9, mm = 0) => { d.setHours(hh, mm, 0, 0); return d; };

  // 1) "tomorrow" [at 5pm]
  const mTomorrow = lower.match(/\btomorrow\b/);
  if (mTomorrow) {
    const d = new Date(base); d.setDate(d.getDate() + 1);
    const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
    if (t) {
      let hh = parseInt(t[1], 10), mm = t[2] ? parseInt(t[2], 10) : 0;
      const ap = t[3]; if (ap) { if (ap === 'pm' && hh < 12) hh += 12; if (ap === 'am' && hh === 12) hh = 0; }
      when = applyTime(d, hh, mm);
    } else { when = applyTime(d, 9, 0); }
  }

  // 2) "in X minutes/hours/days/weeks"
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

  // 3) "on 09/15[/2025]" optionally "at 5pm"
  if (!when) {
    const md = lower.match(/\bon\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
    if (md) {
      const mm = parseInt(md[1], 10) - 1;
      const dd = parseInt(md[2], 10);
      const yyyy = md[3] ? (parseInt(md[3], 10) < 100 ? 2000 + parseInt(md[3], 10) : parseInt(md[3], 10)) : base.getFullYear();
      const d = new Date(yyyy, mm, dd);
      const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
      if (t) {
        let hh = parseInt(t[1], 10), mn = t[2] ? parseInt(t[2], 10) : 0;
        const ap = t[3]; if (ap) { if (ap === 'pm' && hh < 12) hh += 12; if (ap === 'am' && hh === 12) hh = 0; }
        when = applyTime(d, hh, mn);
      } else { when = applyTime(d, 9, 0); }
    }
  }

  // 4) "on Sep 10 [at 3pm]"
  if (!when) {
    const mon = lower.match(/\bon\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*(\d{1,2})(?:,\s*(\d{4}))?/);
    if (mon) {
      const map = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
      const mm = map[mon[1]];
      const dd = parseInt(mon[2], 10);
      const yyyy = mon[3] ? parseInt(mon[3], 10) : base.getFullYear();
      const d = new Date(yyyy, mm, dd);
      const t = lower.match(/\bat\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
      if (t) {
        let hh = parseInt(t[1], 10), mn = t[2] ? parseInt(t[2], 10) : 0;
        const ap = t[3]; if (ap) { if (ap === 'pm' && hh < 12) hh += 12; if (ap === 'am' && hh === 12) hh = 0; }
        when = applyTime(d, hh, mn);
      } else { when = applyTime(d, 9, 0); }
    }
  }

  if (!when) return null;

  // simple title cleanup
  title = title.replace(/\b(remind me|tomorrow|in \d+ (min|mins|minutes|hours|days|weeks)|on \d{1,2}\/\d{1,2}(?:\/\d{2,4})?|on (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s*\d{1,2}(?:,\s*\d{4})?|\bat\s*\d{1,2}(?::\d{2})?\s*(am|pm)?)\b/gi, '').trim();
  if (!title) title = 'Reminder';

  return { title, dueAt: when, timezone: tz };
}
