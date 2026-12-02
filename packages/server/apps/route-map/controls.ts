/**
 * The option row of the route map: single choices (mode, route type), a multiple choice
 * (roads to avoid) and the departure time, drawn from the descriptor show_directions puts
 * in `_meta` (read from its input schema), plus read-only labels for options set in the
 * conversation (truck type, size, weight). Changing a control calls `onChange` with the
 * changed options; the view recalculates the route.
 */

export const ROUTE_OPTIONS_META_KEY = 'ai.nextbillion/routeOptions';

export interface RouteOptions {
  choices: Record<string, string[]>;
  multi: Record<string, string[]>;
  time: string[];
  readOnly: string[];
}

export type OptionValues = Record<string, unknown>;

export function routeOptionsOf(meta: unknown): RouteOptions | undefined {
  const o = (meta as Record<string, unknown> | undefined)?.[ROUTE_OPTIONS_META_KEY] as
    RouteOptions | undefined;
  return o && typeof o.choices === 'object' && typeof o.multi === 'object' ? o : undefined;
}

const LABELS: Record<string, string> = {
  car: 'Car',
  truck: 'Truck',
  motorcycle: 'Motorcycle',
  bike: 'Bike',
  walk: 'Walk',
  fastest: 'Fastest',
  shortest: 'Shortest',
  avoid: 'Avoid',
  toll: 'Tolls',
  highway: 'Highways',
  ferry: 'Ferries',
  tunnel: 'Tunnels',
  uturn: 'U-turns',
  sharp_turn: 'Sharp turns',
  left_turn: 'Left turns',
  right_turn: 'Right turns',
  service_road: 'Service roads',
  departure_time: 'Depart',
  rigid_truck: 'Rigid truck',
  semi_trailer: 'Semi-trailer',
  b_double: 'B-double',
  road_train: 'Road train',
  generic_truck: 'Generic truck',
};

/** Defaults of show_directions, so the control shows what an absent option means. */
export const DEFAULTS: Record<string, string> = { mode: 'car', route_type: 'fastest' };

/** Multiple-choice values listed first, above a separator (the rest are turn rules). */
const COMMON = new Set(['toll', 'highway', 'ferry', 'tunnel']);

export function label(value: string): string {
  return LABELS[value] ?? value.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

/** "Tolls, highways" for the summary line. */
export function avoidPhrase(values: unknown): string | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  return values
    .map((v, i) => (i === 0 ? label(String(v)) : label(String(v)).toLowerCase()))
    .join(', ');
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** <input type="datetime-local"> value for a UNIX time, in local time. */
function localInputValue(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Read-only label texts for options set in the conversation. */
export function readOnlyLabels(values: OptionValues, keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const v = values[key];
    if (v === undefined) continue;
    if (key === 'truck_type' && Array.isArray(v))
      out.push(v.map((t) => label(String(t))).join(' / '));
    else if (key === 'prefer') out.push('Prefers truck routes');
    else if (key === 'require') out.push('Truck routes only');
    else if (key === 'truck_size_cm' && typeof v === 'object' && v) {
      const s = v as { height?: number; width?: number; length?: number };
      const m = (cm?: number): string =>
        typeof cm === 'number' ? `${(cm / 100).toFixed(1)} m` : '?';
      out.push(`${m(s.height)} high · ${m(s.width)} wide · ${m(s.length)} long`);
    } else if (key === 'truck_weight_kg' && typeof v === 'number')
      out.push(`${(v / 1000).toFixed(1)} t`);
    else if (key === 'truck_axle_load' && typeof v === 'number') out.push(`${v} t per axle`);
    else out.push(`${label(key)}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return out;
}

let closeOpenPopover: (() => void) | undefined;
/** The option whose dropdown is open: it stays open when the row is redrawn after a change. */
let openKey: string | undefined;
document.addEventListener('click', () => {
  closeOpenPopover?.();
  openKey = undefined;
});

/** Draws the option row and the read-only labels into `container`. */
export function renderControls(
  container: HTMLElement,
  options: RouteOptions,
  values: OptionValues,
  onChange: (patch: OptionValues) => void,
): void {
  const reopen = openKey;
  closeOpenPopover = undefined;
  container.replaceChildren();
  const bar = el('div', 'nb-bar');
  // Open dropdowns are drawn in the flow under the row (not floating), so the host sizes
  // the view to include them instead of clipping them.
  const panels = el('div', 'nb-panels');

  for (const [key, choices] of Object.entries(options.choices)) {
    const seg = el('div', 'nb-seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', label(key));
    const selected = typeof values[key] === 'string' ? values[key] : DEFAULTS[key];
    for (const choice of choices) {
      const button = el('button', choice === selected ? 'on' : '', label(choice));
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', String(choice === selected));
      button.addEventListener('click', () => {
        if (choice !== selected) onChange({ [key]: choice === DEFAULTS[key] ? undefined : choice });
      });
      seg.appendChild(button);
    }
    bar.appendChild(seg);
  }

  for (const [key, choices] of Object.entries(options.multi)) {
    const chosen = new Set(Array.isArray(values[key]) ? (values[key] as string[]) : []);
    const wrap = el('div', 'nb-drop');
    const button = el('button', 'nb-btn');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'true');
    button.append(label(key));
    if (chosen.size > 0) button.appendChild(el('b', undefined, String(chosen.size)));
    button.append(' ▾');
    const pop = el('div', 'nb-pop');
    pop.hidden = true;
    const ordered = [
      ...choices.filter((c) => COMMON.has(c)),
      ...choices.filter((c) => !COMMON.has(c)),
    ];
    ordered.forEach((choice, i) => {
      if (i > 0 && COMMON.has(ordered[i - 1]!) && !COMMON.has(choice)) pop.appendChild(el('hr'));
      const row = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = chosen.has(choice);
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(choice);
        else chosen.delete(choice);
        // Keep the schema's order; an empty list means no avoid option at all.
        const next = choices.filter((c) => chosen.has(c));
        onChange({ [key]: next.length ? next : undefined });
      });
      row.append(box, label(choice));
      pop.appendChild(row);
    });
    wireDropdown(wrap, button, pop, panels, key, reopen);
    bar.appendChild(wrap);
  }

  for (const key of options.time) {
    const seconds = typeof values[key] === 'number' ? (values[key] as number) : undefined;
    const wrap = el('div', 'nb-drop');
    const button = el(
      'button',
      'nb-btn',
      `${label(key)}: ${seconds ? formatTime(seconds) : 'Now'} ▾`,
    );
    button.type = 'button';
    const pop = el('div', 'nb-pop nb-time');
    pop.hidden = true;
    const now = el('button', 'nb-btn', 'Now');
    now.type = 'button';
    now.addEventListener('click', () => {
      closeOpenPopover?.();
      openKey = undefined;
      if (seconds !== undefined) onChange({ [key]: undefined });
    });
    const input = el('input');
    input.type = 'datetime-local';
    input.value = localInputValue(seconds ?? Math.floor(Date.now() / 1000));
    input.addEventListener('change', () => {
      const ms = new Date(input.value).getTime();
      if (Number.isFinite(ms)) onChange({ [key]: Math.floor(ms / 1000) });
    });
    pop.append(now, input);
    wireDropdown(wrap, button, pop, panels, key, reopen);
    bar.appendChild(wrap);
  }
  container.append(bar, panels);

  const fixed = readOnlyLabels(values, options.readOnly);
  if (fixed.length > 0) {
    const chips = el('div', 'nb-chips');
    for (const text of fixed) chips.appendChild(el('span', 'nb-chip', text));
    chips.appendChild(el('span', 'nb-hint', 'set in the chat; ask there to change'));
    container.appendChild(chips);
  }
}

function wireDropdown(
  wrap: HTMLElement,
  button: HTMLButtonElement,
  pop: HTMLElement,
  panels: HTMLElement,
  key: string,
  reopen: string | undefined,
): void {
  const close = (): void => {
    pop.hidden = true;
    button.classList.remove('open');
    button.setAttribute('aria-expanded', 'false');
    if (closeOpenPopover === close) closeOpenPopover = undefined;
  };
  const open = (): void => {
    pop.hidden = false;
    button.classList.add('open');
    button.setAttribute('aria-expanded', 'true');
    closeOpenPopover = close;
    openKey = key;
  };
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const opening = pop.hidden;
    closeOpenPopover?.();
    openKey = undefined;
    if (opening) open();
  });
  pop.addEventListener('click', (event) => event.stopPropagation());
  wrap.append(button);
  panels.append(pop);
  if (key === reopen) open();
}
