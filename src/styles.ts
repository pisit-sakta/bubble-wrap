// User styles: named blocks of instructions, switched on and off above the message box.
//
// There used to be exactly two, each a trio of settings (userstyle1, userstyle1_name,
// userstyle1_enabled, and the same for 2). Now they are a list of any length. But a
// device that has not picked up this build yet — it keeps running the old one until it
// is next online — reads and writes only those two slots, and its settings arrive here
// through sync. So the slots stay: always written as a copy of the two styles that came
// out of them, and anything an old build changes there is brought back into the list.
import type { Settings, UserStyle } from './types';

const SLOTS = [1, 2] as const;
const slotId = (n: number) => `style${n}`;

type Slot = Pick<UserStyle, 'name' | 'body' | 'enabled'>;
const unused = (n: number): Slot => ({ name: `Style ${n}`, body: '', enabled: false });
function readSlot(s: any, n: number): Slot {
  return { name: String(s[`userstyle${n}_name`] ?? ''), body: String(s[`userstyle${n}`] ?? ''), enabled: !!s[`userstyle${n}_enabled`] };
}
const sameSlot = (a: Slot, b: Slot) => a.name === b.name && a.body === b.body && a.enabled === b.enabled;

// What the two old slots should hold for this list.
export function styleSlots(styles: UserStyle[]): Partial<Settings> {
  const out: any = {};
  for (const n of SLOTS) {
    const st = styles.find(x => x.id === slotId(n));
    const slot: Slot = st ? { name: st.name, body: st.body, enabled: st.enabled } : unused(n);
    out[`userstyle${n}_name`] = slot.name;
    out[`userstyle${n}`] = slot.body;
    out[`userstyle${n}_enabled`] = slot.enabled;
  }
  return out;
}

// Settings as read from disk or pulled from sync → the same settings with a sound list.
// Not for settings this build has just changed itself: there the list is already right
// and the slots are merely behind (state.ts copies them over).
export function withStyles(s: Settings): Settings {
  const raw: unknown = (s as any).userstyles;
  let styles: UserStyle[];
  if (!Array.isArray(raw)) {
    // Written by a build that had no list. Make one from the slots that were in use.
    styles = [];
    for (const n of SLOTS) {
      const slot = readSlot(s, n);
      const named = slot.name.trim() && slot.name !== unused(n).name;
      if (slot.body.trim() || named) styles.push({ id: slotId(n), ...slot });
    }
  } else {
    const seen = new Set<string>();
    styles = [];
    for (const x of raw) {
      if (!x || typeof x !== 'object') continue;
      let id = typeof x.id === 'string' && x.id ? x.id : '';
      while (!id || seen.has(id)) id = `style-${Math.random().toString(36).slice(2, 10)}`;
      seen.add(id);
      styles.push({ id, name: String(x.name ?? ''), body: String(x.body ?? ''), enabled: !!x.enabled });
    }
    // The slots are a copy of the list — unless an old build has written to them since.
    // Then what it wrote is the newer text, and the list takes it.
    const copy = styleSlots(styles);
    for (const n of SLOTS) {
      const slot = readSlot(s, n);
      if (sameSlot(slot, readSlot(copy, n))) continue;
      const at = styles.findIndex(x => x.id === slotId(n));
      if (at >= 0) styles[at] = { ...styles[at], ...slot };
      else if (slot.body.trim()) styles.splice(Math.min(n - 1, styles.length), 0, { id: slotId(n), ...slot });
    }
  }
  return { ...s, userstyles: styles, ...styleSlots(styles) };
}

// What a style is called where there is no room for a blank: its name, or its place.
export function styleName(st: UserStyle, index: number): string {
  return st.name.trim() || `Style ${index + 1}`;
}

export function sameStyles(a: UserStyle[], b: UserStyle[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x.id === y.id && x.name === y.name && x.body === y.body && x.enabled === y.enabled;
  });
}
