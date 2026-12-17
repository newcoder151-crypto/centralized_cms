/* CMS console - remote settings of the M-NVRs (choose units, change settings like the VMS does, history) and remote VMS access */
(function () {
  'use strict';
  const C = window.C; const { h, S, api, badge, fmtTime, ago, label, table, section, kv, actionBtn, qs, toast } = C;
  const V = C.views;
  const R = S.remote = { sel: new Set(), form: {}, ai: {}, aiCams: '', sys: [], adv: [], cat: 'health', tab: null, meta: null, units: [], cur: null, curKey: '', pollId: 0, note: '', expire: 72, filter: { train: '', mnvr: '' } };

  const STATE = { queued: ['waiting for the unit', 'grey'], sent: ['sent to the unit', 'blue'], acked: ['being applied', 'blue'], done: ['applied', 'green'], failed: ['failed', 'red'], cancelled: ['withdrawn', 'grey'] };
  const stateBadge = (s) => badge((STATE[s] || [s, 'grey'])[0], (STATE[s] || [s, 'grey'])[1]);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  /** replaceChildren that skips the null / false holes (a bare null would be written as the text "null") */
  const fill = (el, ...kids) => { el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false)); return el; };
  const pretty = (n) => String(n).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

  // ---------------------------------------------------------------------------------------------------------------------
  // open the VMS of a unit (also used from the fleet drawer)
  // ---------------------------------------------------------------------------------------------------------------------
  C.openVms = async function (id) {
    const w = window.open('', '_blank');   // opened first (a pop-up blocker allows it only straight from the click), pointed at the VMS when the CMS has answered
    if (w) w.document.write('<p style="font:15px system-ui;margin:3em">Opening the M-NVR through the CMS ...</p>');
    try {
      const r = await api(`/remote/units/${id}/vms`, { method: 'POST' });
      if (w) w.location.href = r.url; else window.location.href = r.url;
      toast(`${r.unit}: VMS opened${r.read_only ? ' (read-only view)' : ''}`);
    } catch (ex) { if (w) w.close(); toast(ex.message, 'alert'); }
  };
  C.remoteFor = function (n) { R.sel = new Set([n.id]); R.tab = 'change'; C.go('remote'); };

  // ---------------------------------------------------------------------------------------------------------------------
  // what the operator has changed so far
  // ---------------------------------------------------------------------------------------------------------------------
  const secState = (key) => (R.form[key] = R.form[key] || { values: {}, cams: '' });
  const KEYS = ['health', 'recording', 'hls', 'onvif', 'system_config', 'camera_common', 'camera_image', 'camera_audio', 'analytics', 'advanced'];
  const changedCount = (key) => {
    if (key === 'system_config') return R.sys.length;
    if (key === 'analytics') return Object.values(R.ai).filter(Boolean).length;
    if (key === 'advanced') return R.adv.length;
    return Object.keys(secState(key).values).length;
  };
  const totalChanged = () => KEYS.reduce((a, k) => a + changedCount(k), 0);

  /** The form -> the `sections` the API wants. */
  function collect() {
    const out = {};
    for (const s of R.meta.sections) {
      const st = secState(s.key);
      if (Object.keys(st.values).length) out[s.key] = { ...st.values, ...(s.per_camera && st.cams ? { camera_nos: st.cams } : {}) };
    }
    if (R.sys.length) out.system_config = { items: R.sys.map((i) => ({ key: i.key, value: i.value })) };
    const items = Object.entries(R.ai).filter(([, v]) => v).map(([analytic, state]) => ({ analytic, state, label: ((curModels().find((m) => m.name === analytic)) || {}).label || undefined }));
    if (items.length) out.analytics = { items, camera_nos: R.aiCams || undefined };
    if (R.adv.length) out.advanced = { ops: R.adv.map((i) => ({ method: i.method, path: i.path, body: i.body || undefined, each_camera: i.each_camera })) };
    return out;
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // what the chosen M-NVRs have NOW (read from them; shown in every control)
  // ---------------------------------------------------------------------------------------------------------------------
  const curModels = () => (R.cur && R.cur.merged ? R.cur.merged.models : []);
  /** { value } when every chosen M-NVR (and camera) has the same, { mixed: [...] } when they differ, undefined when unknown. */
  const baseSetting = (sec, name) => (R.cur && R.cur.merged.settings[sec] ? R.cur.merged.settings[sec][name] : undefined);
  const baseSystem = (key) => (R.cur && R.cur.merged.system ? R.cur.merged.system[key] : undefined);
  const baseAi = (name) => (R.cur && R.cur.merged.ai ? R.cur.merged.ai[name] : undefined);
  const shownVal = (f, v) => (f.type === 'bool' ? (v ? 'On' : 'Off') : (f.labels && f.labels[v]) || String(v));
  const selKey = () => [...R.sel].sort((a, b) => a - b).join(',');

  /** Ask the chosen M-NVRs for their current settings and show them as they arrive. scope 'camera' = what the cameras report (picture, audio). */
  async function loadCurrent(redraw, { scope = 'core', force = false } = {}) {
    const ids = [...R.sel]; const my = ++R.pollId;
    if (!ids.length) { R.cur = null; R.curKey = ''; redraw(); return; }
    R.curKey = selKey();
    try { await api('/remote/read-many', { method: 'POST', body: { nvr_ids: ids, scope, force, max_age_s: scope === 'camera' ? 300 : 120 } }); } catch (ex) { toast(ex.message, 'alert'); }
    for (let i = 0; i < 60 && my === R.pollId; i++) {
      let cur; try { cur = await api('/remote/current' + qs({ nvr_ids: ids.join(',') })); } catch (_) { return; }
      if (my !== R.pollId) return;
      R.cur = cur; redraw();
      if (!cur.waiting.length) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /** One line about where the shown values come from. */
  function curStatus() {
    const ids = R.sel.size; const c = R.cur;
    if (!ids) return h('span', { class: 'muted' }, 'Choose M-NVRs in step 1: their current settings are then shown in every field.');
    if (!c) return h('span', { class: 'muted' }, 'Reading the current settings from the M-NVRs ...');
    const got = c.units.filter((u) => u.answered); const oldest = got.reduce((a, u) => (!a || new Date(u.at) < new Date(a) ? u.at : a), null);
    const stale = oldest && Date.now() - new Date(oldest) > 10 * 60000;
    return h('span', { class: 'rs-curstat' },
      c.waiting.length ? badge(`reading ... ${got.length} of ${ids} M-NVRs answered`, 'blue') : got.length === ids ? badge(`current settings read from ${plural(ids, 'M-NVR')}${stale ? ' - as of ' + ago(oldest) : ''}`, stale ? 'amber' : 'green') : badge(`${got.length} of ${ids} M-NVRs answered`, got.length ? 'amber' : 'grey'),
      c.unread.length || c.failed.length ? h('span', { class: 'muted' }, `${plural(c.unread.length + c.failed.length, 'M-NVR')} did not answer yet (offline? an old bridge?) - their values are not included`) : null);
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // small controls
  // ---------------------------------------------------------------------------------------------------------------------
  /** A segmented control: [{v, text, tone}] -> onPick(v). */
  function seg(options, current, onPick, cls) {
    const box = h('div', { class: `rs-seg ${cls || ''}`, role: 'group' });
    const draw = (cur) => fill(box, ...options.map(({ v, text, tone }) => h('button', { type: 'button', class: `${cur === v ? 'on' : ''} ${tone || ''}`, onclick: () => { onPick(v); draw(v); } }, text)));
    draw(current);
    return box;
  }

  /**
   * One setting of a section, drawn like the VMS control for it and PRE-FILLED with what the chosen M-NVRs have now. Changing it to a different
   * value makes it part of the push (blue); putting it back, or the x, drops it. When the M-NVRs differ the field says "mixed" and keeps them as they are until you pick a value.
   */
  function field(secKey, f, onChange) {
    const st = secState(secKey);
    const box = h('div', { class: 'rs-f' });
    const draw = () => {
      const base = baseSetting(secKey, f.name);
      const has = st.values[f.name] !== undefined;
      const known = base && base.value !== undefined;
      const mixed = !has && base && base.mixed;
      const cur = has ? st.values[f.name] : known ? base.value : undefined;
      box.classList.toggle('changed', has);
      const set = (v) => { if (known && String(v) === String(base.value)) delete st.values[f.name]; else st.values[f.name] = v; onChange(); draw(); };
      const clear = () => { delete st.values[f.name]; onChange(); draw(); };
      const mixedText = base && base.mixed ? base.mixed.map((v) => shownVal(f, v)).join(' / ') : '';
      let ctl;
      if (f.type === 'bool') {
        const opts = [...(known ? [] : [{ v: undefined, text: mixed ? 'Mixed' : 'Keep' }]), { v: true, text: 'On', tone: 'good' }, { v: false, text: 'Off', tone: 'bad' }];
        ctl = seg(opts, cur, (v) => { if (v === undefined) clear(); else set(v); });
      } else if (f.type === 'enum') {
        ctl = h('select', { onchange: (e) => { const raw = e.target.value; if (raw === '') clear(); else set(f.options.find((o) => String(o) === raw)); } },
          known ? null : h('option', { value: '' }, mixed ? `- mixed: ${mixedText} (keep) -` : '- keep as is -'),
          f.options.map((o) => h('option', { value: String(o), selected: cur !== undefined && String(cur) === String(o) }, shownVal(f, o))));
      } else if (f.ui === 'slider') {
        const out = h('output', { class: 'rs-val' }, cur !== undefined ? String(cur) : mixed ? 'mixed' : 'keep');
        const rng = h('input', { type: 'range', min: f.min, max: f.max, step: 1, value: cur !== undefined ? cur : Math.round((f.min + f.max) / 2), class: cur === undefined ? 'untouched' : '',
          oninput: (e) => { out.textContent = e.target.value; rng.classList.remove('untouched'); const v = Number(e.target.value); if (known && String(v) === String(base.value)) delete st.values[f.name]; else st.values[f.name] = v; box.classList.toggle('changed', st.values[f.name] !== undefined); x.classList.toggle('hidden', st.values[f.name] === undefined); onChange(); } });
        ctl = h('div', { class: 'rs-range' }, rng, out);
      } else {
        ctl = h('input', { type: f.type === 'number' ? 'number' : 'text', value: cur !== undefined ? cur : '', placeholder: mixed ? `mixed: ${mixedText} - keep` : known ? '' : f.hint ? `keep as is - ${f.hint}` : 'keep as is', step: f.type === 'number' ? (f.int ? 1 : 'any') : undefined, min: f.min, max: f.max,
          oninput: (e) => { if (e.target.value === '') { if (known) { st.values[f.name] = undefined; delete st.values[f.name]; } else delete st.values[f.name]; } else { const v = f.type === 'number' ? Number(e.target.value) : e.target.value; if (known && String(v) === String(base.value)) delete st.values[f.name]; else st.values[f.name] = v; } box.classList.toggle('changed', st.values[f.name] !== undefined); x.classList.toggle('hidden', st.values[f.name] === undefined); onChange(); } });
      }
      const x = h('button', { type: 'button', class: `rs-x ${has ? '' : 'hidden'}`, title: known ? 'Back to what it is now' : 'Keep this setting as it is', onclick: clear }, C.ic('x', 12));
      const now = has && known ? `now ${shownVal(f, base.value)}` : mixed ? `differs: ${mixedText}` : '';
      box.replaceChildren(...[h('div', { class: 'rs-fh' }, h('label', {}, f.label), x), ctl, now ? h('div', { class: 'rs-now' }, now) : f.hint && (f.type === 'bool' || f.ui === 'slider' || f.type === 'enum') ? h('div', { class: 'hint' }, f.hint) : null].filter(Boolean));
    };
    draw();
    box.redraw = draw;
    return box;
  }

  const camBox = (get, setv, hint) => h('div', { class: 'rs-cams' }, h('label', {}, 'Cameras'), h('input', { value: get() || '', placeholder: 'all cameras  -  or numbers, e.g. 1,2,5', oninput: (e) => setv(e.target.value) }), h('div', { class: 'hint' }, hint || 'Applied to every camera of each selected M-NVR unless you list camera numbers.'));

  // ---------------------------------------------------------------------------------------------------------------------
  // step 1: choose the M-NVRs
  // ---------------------------------------------------------------------------------------------------------------------
  function unitCard(u, onChange) {
    const on = R.sel.has(u.id);
    return h('button', { type: 'button', class: `rs-unit ${on ? 'on' : ''} ${u.online ? '' : 'off'}`, title: u.mnvr_uid, onclick: () => { if (R.sel.has(u.id)) R.sel.delete(u.id); else R.sel.add(u.id); onChange(); } },
      h('span', { class: `rs-dot ${u.online ? 'on' : ''}` }), h('span', { class: 'rs-un' }, h('b', {}, u.name), h('small', {}, `M${String(u.unit_no).padStart(2, '0')} - ${plural(u.cameras || 0, 'camera')}`)),
      h('span', { class: 'rs-tag' }, on ? C.ic('check', 13) : null, u.online ? null : h('i', {}, 'offline'), u.remote_ready ? null : h('i', { class: 'warn', title: 'Its bridge has not reported remote-settings support yet' }, 'old bridge')));
  }

  function groupByTrain(units) {
    const by = new Map();
    for (const u of units) { const k = (u.train_no || '').trim(); if (!by.has(k)) by.set(k, []); by.get(k).push(u); }
    return [[...by.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, undefined, { numeric: true }))), by];
  }

  function picker(onChange) {
    const [trains, byTrain] = groupByTrain(R.units);
    if (!trains.length) return h('div', { class: 'nt-empty' }, 'No M-NVR matches.');
    return h('div', { class: 'rs-trains' }, trains.map((t) => {
      const list = byTrain.get(t).sort((a, b) => a.unit_no - b.unit_no);
      const all = list.every((u) => R.sel.has(u.id)); const some = list.some((u) => R.sel.has(u.id));
      return h('div', { class: 'rs-train' },
        h('header', {}, h('label', { class: 'nt-check' }, h('input', { type: 'checkbox', checked: all, indeterminate: some && !all, onchange: (e) => { list.forEach((u) => (e.target.checked ? R.sel.add(u.id) : R.sel.delete(u.id))); onChange(); } }), h('b', {}, t ? `Train ${t}` : 'No train number')),
          h('span', { class: 'muted' }, `${plural(list.length, 'M-NVR')} - ${list.filter((u) => u.online).length} online`)),
        h('div', { class: 'rs-units' }, list.map((u) => unitCard(u, onChange))));
    }));
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // step 2: the settings, one category at a time (like the VMS Settings page)
  // ---------------------------------------------------------------------------------------------------------------------
  const CATS = () => {
    const sec = (k) => R.meta.sections.find((s) => s.key === k);
    return [
      { key: 'health', title: 'Health monitor', sub: 'CPU, memory and disk levels', ic: 'activity' },
      { key: 'recording', title: 'Recording', sub: 'Retention, segments, storage', ic: 'film' },
      { key: 'hls', title: 'Live view (HLS)', sub: 'Segments of the live stream', ic: 'play' },
      { key: 'onvif', title: 'ONVIF discovery', sub: 'How cameras are found', ic: 'search' },
      { key: 'system_config', title: 'System configuration', sub: 'Train no., time sync, GPS', ic: 'cog' },
      { key: 'camera_common', title: 'Cameras: stream', sub: 'RTSP transport, AI switch', ic: 'camera' },
      { key: 'camera_image', title: 'Cameras: image', sub: 'Brightness, contrast, IR cut', ic: 'sun' },
      { key: 'camera_audio', title: 'Cameras: audio', sub: 'Encoding, bitrate, rate', ic: 'bell' },
      { key: 'analytics', title: 'AI models', sub: 'Which models run, Live or Test', ic: 'zap' },
      ...(R.meta.advanced ? [{ key: 'advanced', title: 'Advanced', sub: 'Any other VMS setting', ic: 'lock' }] : []),
    ].map((c) => ({ ...c, section: sec(c.key) }));
  };

  function sectionPanel(c, onChange) {
    const s = c.section; const st = secState(c.key);
    return h('div', { class: 'rs-panel' }, h('p', { class: 'nt-help' }, s.help), h('div', { class: 'rs-grid' }, s.fields.map((f) => field(c.key, f, onChange))),
      s.per_camera ? camBox(() => st.cams, (v) => { st.cams = v; }) : null);
  }

  const sysFrom = (def, raw) => (def.type === 'bool' ? raw === '1' || raw === 'true' || raw === true : def.type === 'number' ? Number(raw) : String(raw));
  const sysDefault = (def) => { const b = baseSystem(def.key); return b && b.value !== undefined ? sysFrom(def, b.value) : def.type === 'bool' ? true : def.type === 'enum' ? def.options[0] : ''; };
  function systemPanel(onChange) {
    const box = h('div', { class: 'rs-rows' });
    const draw = () => {
      fill(box, ...R.sys.map((it, i) => {
        const def = R.meta.system_keys.find((k) => k.key === it.key) || R.meta.system_keys[0];
        const val = def.type === 'bool' ? seg([{ v: true, text: 'On', tone: 'good' }, { v: false, text: 'Off', tone: 'bad' }], it.value, (v) => { it.value = v; onChange(); })
          : def.type === 'enum' ? h('select', { onchange: (e) => { it.value = e.target.value; onChange(); } }, def.options.map((o) => h('option', { value: o, selected: it.value === o }, o)))
            : h('input', { type: def.type === 'number' ? 'number' : 'text', value: it.value ?? '', placeholder: def.hint || '', oninput: (e) => { it.value = def.type === 'number' ? Number(e.target.value) : e.target.value; onChange(); } });
        const nowB = baseSystem(it.key); const nowTxt = nowB ? (nowB.value !== undefined ? `now ${def.type === 'bool' ? (sysFrom(def, nowB.value) ? 'On' : 'Off') : nowB.value}` : `differs: ${nowB.mixed.join(' / ')}`) : '';
        return h('div', { class: 'rs-row' },
          h('select', { onchange: (e) => { it.key = e.target.value; it.value = sysDefault(R.meta.system_keys.find((k) => k.key === it.key)); draw(); onChange(); } }, R.meta.system_keys.map((k) => h('option', { value: k.key, selected: k.key === it.key }, k.label + (k.per_unit ? ' (one unit only)' : '')))),
          h('div', { class: 'rs-val2' }, val, nowTxt ? h('div', { class: 'rs-now' }, nowTxt) : null), h('button', { type: 'button', class: 'btn sm', title: 'Remove', onclick: () => { R.sys.splice(i, 1); draw(); onChange(); } }, C.ic('x', 12)));
      }), R.sys.length ? null : h('div', { class: 'nt-empty' }, 'Nothing chosen yet. Add the settings of the M-NVR system configuration page that should change.'),
      h('button', { type: 'button', class: 'btn sm', onclick: () => { const d = R.meta.system_keys.find((k) => !R.sys.some((i) => i.key === k.key)) || R.meta.system_keys[0]; R.sys.push({ key: d.key, value: sysDefault(d) }); draw(); onChange(); } }, C.ic('plus', 12), ' Add a setting'));
    };
    draw();
    return h('div', { class: 'rs-panel' }, h('p', { class: 'nt-help' }, 'The same keys as the M-NVR\'s system configuration page. Device name, coach number and installation date belong to one unit and can only be pushed to a single M-NVR.'), box);
  }

  /** The AI models the chosen M-NVRs report (what the VMS lists), each a drop-down showing how it runs now (Live / Test mode / Off). */
  function aiPanel(onChange) {
    const box = h('div', { class: 'rs-panel' });
    const STATES = [['live', 'Live'], ['test', 'Test mode'], ['off', 'Off']];
    const draw = () => {
      const ids = [...R.sel]; const c = R.cur; const models = [...curModels()];
      for (const n of Object.keys(R.ai)) if (!models.find((x) => x.name === n)) models.push({ name: n, label: pretty(n), units: [] });
      const answered = c ? c.units.filter((u) => u.answered).length : 0;
      const rows = models.map((md) => {
        const base = baseAi(md.name); const known = base && base.value !== undefined; const has = R.ai[md.name] !== undefined;
        const shown = has ? R.ai[md.name] : known ? base.value : '';
        const mixedTxt = base && base.mixed ? base.mixed.map((v) => (STATES.find((x) => x[0] === v) || [v, v])[1]).join(' / ') : '';
        const sel = h('select', { class: has ? 'changed' : '', onchange: (e) => { const v = e.target.value; if (v === '' || (known && v === base.value)) delete R.ai[md.name]; else R.ai[md.name] = v; onChange(); draw(); } },
          known ? null : h('option', { value: '' }, base && base.mixed ? `- mixed: ${mixedTxt} (keep) -` : '- keep as is -'),
          STATES.map(([v, t]) => h('option', { value: v, selected: shown === v }, t)));
        return h('div', { class: `rs-model ${has ? 'changed' : ''}` },
          h('div', { class: 'rs-mn' }, h('b', {}, md.label), h('small', { class: 'mono' }, md.name),
            c && answered && md.units.length < answered ? h('span', { class: 'rs-tag' }, h('i', { class: 'warn' }, `only on ${md.units.length} of ${answered} M-NVRs`)) : null,
            has && known ? h('span', { class: 'rs-now' }, `now ${(STATES.find((x) => x[0] === base.value) || [0, base.value])[1]}`) : null),
          sel);
      });
      fill(box,
        h('p', { class: 'nt-help' }, 'The models are read from the M-NVRs themselves, as the VMS lists them. Each drop-down shows how the model runs now: Live raises real alerts, Test mode only logs detections as [SHADOW] events, Off does not run it. Choosing a different state changes it on every camera of the chosen M-NVRs; switching a model on also turns the camera\'s AI detection switch on, as the VMS does.'),
        !ids.length ? h('div', { class: 'nt-empty' }, 'Choose M-NVRs in step 1 first.') : !c ? h('div', { class: 'nt-empty' }, 'Reading the model list from the M-NVRs ...')
          : (rows.length ? h('div', { class: 'rs-models' }, rows) : h('div', { class: 'nt-empty' }, c.waiting.length ? 'Waiting for the M-NVRs to answer ...' : 'No M-NVR has reported a model list (offline, or an old bridge).')),
        camBox(() => R.aiCams, (v) => { R.aiCams = v; }));
    };
    draw(); box.redraw = draw; aiPanel.cur = box;
    return box;
  }

  function advancedPanel(onChange) {
    const box = h('div', { class: 'rs-rows' });
    const draw = () => {
      fill(box, ...R.adv.map((it, i) => h('div', { class: 'rs-row adv' },
        h('select', { onchange: (e) => { it.method = e.target.value; } }, R.meta.advanced.methods.map((m) => h('option', { value: m, selected: it.method === m }, m))),
        h('input', { value: it.path || '', placeholder: '/api/...', oninput: (e) => { it.path = e.target.value.trim(); } }),
        h('input', { value: it.body || '', placeholder: 'body as JSON', oninput: (e) => { it.body = e.target.value; } }),
        h('label', { class: 'nt-check' }, h('input', { type: 'checkbox', checked: !!it.each_camera, onchange: (e) => { it.each_camera = e.target.checked; } }), 'each camera'),
        h('button', { type: 'button', class: 'btn sm', onclick: () => { R.adv.splice(i, 1); draw(); onChange(); } }, C.ic('x', 12)))),
      R.adv.length ? null : h('div', { class: 'nt-empty' }, 'No operations yet.'),
      h('button', { type: 'button', class: 'btn sm', onclick: () => { R.adv.push({ method: 'PUT', path: '', body: '' }); draw(); onChange(); } }, C.ic('plus', 12), ' Add an operation'));
    };
    draw();
    return h('div', { class: 'rs-panel' }, h('p', { class: 'nt-help' }, `Any other VMS setting, one operation per line (super administrators only). Example path: ${R.meta.advanced.path_hint}`), box);
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // the "Change settings" tab
  // ---------------------------------------------------------------------------------------------------------------------
  function stepCard(n, title, sub, ...kids) {
    return h('section', { class: 'nt-card' }, h('header', {}, h('span', { class: 'num' }, n), h('div', {}, h('h3', {}, title), h('p', { class: 'sub' }, sub))), kids);
  }

  function changeTab() {
    const root = h('div', { class: 'rs-change' });
    const cats = CATS();
    if (!cats.find((c) => c.key === R.cat)) R.cat = cats[0].key;

    // the three steps on top (as in E-mail & SMS)
    const stepEls = [1, 2, 3].map(() => h('div', { class: 'nt-step' }, h('span', { class: 'num' }), h('div', {}, h('b', {}), h('span', { class: 's' }))));
    const stepInfo = () => {
      const sel = R.sel.size; const ch = totalChanged();
      const data = [['M-NVRs', sel ? `${plural(sel, 'M-NVR')} chosen` : 'none chosen yet', sel > 0], ['Settings', ch ? `${plural(ch, 'change')} ready` : 'nothing changed yet', ch > 0], ['Send', sel && ch ? 'ready to review' : 'choose 1 and 2 first', false]];
      stepEls.forEach((el, i) => { el.classList.toggle('done', data[i][2]); el.querySelector('b').textContent = data[i][0]; el.querySelector('.s').textContent = data[i][1]; el.querySelector('.num').replaceChildren(data[i][2] ? C.ic('check', 14) : document.createTextNode(String(i + 1))); });
    };

    // card 1: the M-NVRs
    const pickBox = h('div', {});
    const selInfo = h('span', { class: 'fcount' });
    const drawPick = () => { pickBox.replaceChildren(picker(onSel)); selInfo.textContent = `${R.sel.size} selected`; };
    let selTimer = null;
    const onSel = () => {
      drawPick(); stepInfo(); drawSend(); R.cur = null; R.curKey = ''; drawStatus(); drawPanel();
      clearTimeout(selTimer); selTimer = setTimeout(() => startLoad(false), 500);   // read what they have now, once the choice settles
    };
    const filt = (key, lab, ph) => h('label', { class: 'fsel grow' }, h('span', {}, lab), h('input', { class: 'fsearch', type: 'search', value: R.filter[key], placeholder: ph, onchange: (e) => { R.filter[key] = e.target.value.trim(); C.refresh(); } }));
    const selAll = (on) => { R.units.forEach((u) => (on ? R.sel.add(u.id) : R.sel.delete(u.id))); onSel(); };
    const card1 = stepCard(1, 'Choose the M-NVRs', 'Tick a whole train or single M-NVRs. Their current settings are read from them and shown in step 2; the change is applied as soon as each one is connected.',
      h('div', { class: 'filterbar searchbar' }, filt('train', 'Train no.', '12301'), filt('mnvr', 'M-NVR', 'id, no. or name'), selInfo,
        h('button', { class: 'btn sm', onclick: () => selAll(true) }, 'Select all shown'), h('button', { class: 'btn sm', onclick: () => selAll(false) }, 'Clear')), pickBox);

    // card 2: the settings, pre-filled with what the M-NVRs have now
    const nav = h('nav', { class: 'rs-cats' });
    const panelBox = h('div', { class: 'rs-panelbox' });
    const drawNav = () => fill(nav, ...cats.map((c) => { const n = changedCount(c.key); return h('button', { type: 'button', class: `rs-cat ${R.cat === c.key ? 'on' : ''}`, onclick: () => { R.cat = c.key; drawNav(); drawPanel(); ensureCamera(); } }, h('span', { class: 'ic' }, C.ic(c.ic, 16)), h('span', { class: 'tx' }, h('b', {}, c.title), h('small', {}, c.sub)), n ? h('span', { class: 'pill' }, n) : null); }));
    const onChange = () => { drawNav(); stepInfo(); drawSend(); drawHead(); };
    const headBox = h('div', { class: 'nt-tilehead' });
    const bodyBox = h('div', {});
    const drawHead = () => {
      const c = cats.find((x) => x.key === R.cat); const n = changedCount(c.key);
      const reset = h('button', { type: 'button', class: 'btn sm', disabled: !n, onclick: () => { if (c.key === 'system_config') R.sys = []; else if (c.key === 'analytics') { R.ai = {}; R.aiCams = ''; } else if (c.key === 'advanced') R.adv = []; else R.form[c.key] = { values: {}, cams: '' }; onChange(); drawPanel(); } }, 'Back to current values');
      fill(headBox, h('h4', {}, c.title), n ? h('span', { class: 'nt-chip ok' }, `${plural(n, 'change')} ready`) : h('span', { class: 'nt-chip' }, 'nothing changed'), h('span', { class: 'spacer' }), reset);
    };
    const drawPanel = () => {
      const c = cats.find((x) => x.key === R.cat);
      drawHead();
      const camLevel = c.key === 'camera_image' || c.key === 'camera_audio';
      const camNote = camLevel && R.sel.size && R.cur && R.cur.waiting.length ? h('div', { class: 'nt-help' }, 'Asking the cameras for their current picture / audio settings (each camera is asked over ONVIF, this can take a little while) ...') : null;
      fill(bodyBox, camNote, c.key === 'system_config' ? systemPanel(onChange) : c.key === 'analytics' ? aiPanel(onChange) : c.key === 'advanced' ? advancedPanel(onChange) : sectionPanel(c, onChange));
    };
    panelBox.append(h('div', { class: 'nt-tile' }, headBox, bodyBox));
    const statusRow = h('div', { class: 'rs-readrow' });
    const drawStatus = () => fill(statusRow, curStatus(), R.sel.size ? h('button', { type: 'button', class: 'btn sm', onclick: () => startLoad(true) }, 'Read again') : null);
    const redraw = () => { drawStatus(); drawPanel(); };
    const startLoad = async (force) => { drawStatus(); await loadCurrent(redraw, { force }); ensureCamera(); };
    const ensureCamera = () => {
      if (!R.sel.size || !R.cur || !['camera_image', 'camera_audio'].includes(R.cat)) return;
      if (R.cur.camera_answered >= R.cur.units.filter((u) => u.answered && u.remote_v >= 2).length && R.cur.camera_answered > 0) return;
      if (R.camAsked === selKey()) return; R.camAsked = selKey();
      loadCurrent(redraw, { scope: 'camera' });
    };
    const card2 = stepCard(2, 'Choose what to change', 'Every field shows what the chosen M-NVRs have now. Change only what should change (it turns blue); "mixed" means they differ and stay as they are until you pick a value.', statusRow, h('div', { class: 'rs-cols' }, nav, panelBox));

    // card 3: review and send
    const sendBox = h('div', {});
    const drawSend = () => {
      let sections = {}; try { sections = collect(); } catch (_) { /* partial form */ }
      const titles = Object.keys(sections).map((k) => (CATS().find((c) => c.key === k) || {}).title).filter(Boolean);
      const note = h('input', { value: R.note, placeholder: 'Reason / reference (kept in the history and the audit trail)', oninput: (e) => { R.note = e.target.value; } });
      const expire = h('select', { onchange: (e) => { R.expire = Number(e.target.value); } }, [[1, '1 hour'], [6, '6 hours'], [24, '24 hours'], [72, '3 days'], [168, '7 days'], [0, 'never']].map(([v, t]) => h('option', { value: v, selected: R.expire === v }, t)));
      const go = h('button', { class: 'btn primary', disabled: !R.sel.size || !titles.length, onclick: async (e) => {
        const b = e.currentTarget; b.disabled = true;
        try {
          const body = { nvr_ids: [...R.sel], sections: collect(), note: R.note, expire_hours: R.expire };
          const pre = await api('/remote/push', { method: 'POST', body: { ...body, dry_run: true } });
          confirmPush(pre, body);
        } catch (ex) { toast(ex.message, 'alert'); } finally { b.disabled = false; }
      } }, 'Review and send ...');
      fill(sendBox, 
        h('div', { class: 'rs-sum' }, h('div', {}, h('span', { class: 'muted' }, 'To '), R.sel.size ? h('b', {}, plural(R.sel.size, 'M-NVR')) : h('span', { class: 'muted' }, 'no M-NVR chosen yet')),
          h('div', {}, h('span', { class: 'muted' }, 'Changing '), titles.length ? titles.map((l) => h('span', { class: 'nt-chip ok' }, l)) : h('span', { class: 'muted' }, 'nothing yet'))),
        h('div', { class: 'nt-form' }, h('div', { class: 'nt-field wide' }, h('label', {}, 'Note'), note), h('div', { class: 'nt-field' }, h('label', {}, 'If an M-NVR is offline, withdraw the change after'), expire)),
        h('div', { class: 'nt-actions' }, go));
    };
    const card3 = stepCard(3, 'Review and send', 'You see exactly what will be sent to which M-NVRs before anything leaves.', sendBox);

    root.append(h('div', { class: 'nt-steps' }, stepEls), card1, card2, card3);
    drawPick(); drawNav(); drawPanel(); drawStatus(); drawSend(); stepInfo();
    if (R.sel.size && (!R.cur || R.curKey !== selKey())) { R.cur = null; drawStatus(); startLoad(false); } else if (R.sel.size) ensureCamera();
    return root;
  }

  function confirmPush(pre, body) {
    const list = h('div', { class: 'rs-confirm' },
      pre.warnings.length ? h('div', { class: 'rs-warn' }, pre.warnings.map((w) => h('div', {}, C.ic('alert', 13), ' ', w))) : null,
      h('h4', {}, plural(pre.units.length, 'M-NVR')), h('div', { class: 'rs-chips' }, pre.units.map((u) => h('span', { class: 'chip' }, `${u.train_no ? u.train_no + ' / ' : ''}${u.name}${u.online ? '' : ' (offline)'}`))),
      h('h4', {}, 'What will be changed'), h('ul', {}, pre.summary.map((s) => h('li', {}, h('b', {}, s.label), s.camera_nos ? ` (cameras ${s.camera_nos.join(', ')})` : '', s.changes ? ': ' + Object.entries(s.changes).map(([k, v]) => `${label(k)} = ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ') : s.count ? `: ${plural(s.count, 'operation')}` : ''))),
      h('p', { class: 'muted' }, `${plural(pre.operations.length, 'operation')} per M-NVR. A camera setting is applied to every camera of the M-NVR; a camera that refuses it is reported by number.`));
    C.formDialog({ title: 'Send these settings?', sub: 'The M-NVRs apply them as soon as they are connected. Follow the result in Push history.', submitLabel: `Send to ${plural(pre.units.length, 'M-NVR')}`, fields: [], submit: async () => {
      const r = await api('/remote/push', { method: 'POST', body });
      toast(`Sent to ${plural(r.units.length, 'M-NVR')} - push ${r.batch_ref}`); R.form = {}; R.ai = {}; R.aiCams = ''; R.sys = []; R.adv = []; R.cur = null; R.camAsked = ''; R.tab = 'history'; C.go('remote'); setTimeout(() => openPush(r.batch_ref), 300);
    } });
    document.querySelector('dialog[open] form').prepend(list);
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // history
  // ---------------------------------------------------------------------------------------------------------------------
  async function historyTab() {
    const rows = await api('/remote/pushes');
    if (!rows.length) return h('div', { class: 'nt-card' }, h('div', { class: 'nt-empty' }, 'No settings have been pushed yet. Use "Change settings" to send the first one.'));
    return h('div', { class: 'rs-hist' }, rows.map((p) => {
      const tot = p.units || 1; const part = (n, cls) => (n ? h('i', { class: cls, style: `width:${(n / tot) * 100}%`, title: `${n}` }) : null);
      return h('button', { type: 'button', class: 'rs-push', onclick: () => openPush(p.batch_ref) },
        h('div', { class: 'top' }, h('div', { class: 'what' }, (p.summary || []).map((s) => h('span', { class: 'nt-chip ok' }, s.label))), h('span', { class: 'muted' }, fmtTime(p.created_at))),
        h('div', { class: 'meta' }, h('span', {}, `by ${p.by || '?'}`), h('span', {}, plural(p.units, 'M-NVR')), p.note ? h('span', { class: 'rs-pnote' }, p.note) : null, h('span', { class: 'mono muted' }, p.batch_ref)),
        h('div', { class: 'bar' }, part(p.done, 'ok'), part(p.failed, 'bad'), part(p.open, 'wait'), part(p.cancelled, 'off')),
        h('div', { class: 'cnt' }, p.done ? badge(`${p.done} applied`, 'green') : null, p.failed ? badge(`${p.failed} failed`, 'red') : null, p.open ? badge(`${p.open} waiting`, 'blue') : null, p.cancelled ? badge(`${p.cancelled} withdrawn`, 'grey') : null));
    }));
  }

  function openPush(ref) {
    C.openDrawer(`push-${ref}`, async () => {
      const d = await api(`/remote/pushes/${encodeURIComponent(ref)}`);
      const open = d.units.some((u) => ['queued', 'sent'].includes(u.status));
      const failed = d.units.some((u) => ['failed', 'cancelled'].includes(u.status));
      const rows = d.units.map((u) => {
        const ops = (u.result && u.result.ops) || [];
        const bad = ops.filter((o) => !o.ok);
        return h('tr', {}, h('td', {}, h('b', {}, u.name), h('div', { class: 'muted' }, u.train_no ? `Train ${u.train_no}` : '')), h('td', {}, stateBadge(u.status), u.completed_at ? h('div', { class: 'muted' }, ago(u.completed_at)) : u.status === 'queued' ? h('div', { class: 'muted' }, 'waiting for coverage') : null),
          h('td', {}, u.result && u.result.ok != null ? `${u.result.ok} ok${u.result.failed ? `, ${u.result.failed} failed` : ''}` : '', bad.slice(0, 6).map((o) => h('div', { class: 'cl bad' }, `${o.label || o.path}${o.camera_no != null ? ` - camera ${o.camera_no}` : ''}: ${o.error}`)), u.result && u.result.error && !bad.length ? h('div', { class: 'cl bad' }, u.result.error) : null));
      });
      return C.drawerShell(`Push ${ref}`,
        section('Push', kv([['Sent', `${fmtTime(d.created_at)} by ${d.by}`], d.note ? ['Note', d.note] : null, d.expires_at ? ['Withdrawn if not taken by', fmtTime(d.expires_at)] : null, d.retry_of ? ['Retry of', d.retry_of] : null,
          ['Changes', d.summary.map((s) => h('div', {}, h('b', {}, s.label), s.changes ? ': ' + Object.entries(s.changes).map(([k, v]) => `${label(k)} = ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ') : ''))]]),
        h('div', { class: 'actions mt' }, open ? actionBtn('Withdraw what is still waiting', async () => { const r = await api(`/remote/pushes/${encodeURIComponent(ref)}/cancel`, { method: 'POST' }); toast(`${r.withdrawn} withdrawn`); C.reloadDrawer(); C.refresh(); }, 'sm danger') : null,
          failed && C.isAdmin() ? actionBtn('Send again to the failed / withdrawn units', async () => { const r = await api(`/remote/pushes/${encodeURIComponent(ref)}/retry`, { method: 'POST' }); toast(`Sent again as ${r.batch_ref}`); C.refresh(); openPush(r.batch_ref); }, 'sm') : null)),
        section('M-NVRs', table(['M-NVR', 'State', 'Result'], rows)));
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------
  // open the VMS
  // ---------------------------------------------------------------------------------------------------------------------
  function vmsTab() {
    const admin = C.isAdmin();
    const [trains, byTrain] = groupByTrain(R.units);
    return h('div', {},
      h('div', { class: 'nt-help' }, admin ? 'Administrators see and change everything in the M-NVR\'s VMS; operators get a read-only view. It opens in a new tab and works while the train has coverage; live video comes as HLS (a few seconds behind).' : 'You get a read-only view of the M-NVR\'s VMS in a new tab. It works while the train has coverage; live video comes as HLS (a few seconds behind).'),
      h('div', { class: 'filterbar searchbar' }, ...['train', 'mnvr'].map((key) => h('label', { class: 'fsel grow' }, h('span', {}, key === 'train' ? 'Train no.' : 'M-NVR'), h('input', { class: 'fsearch', type: 'search', value: R.filter[key], placeholder: key === 'train' ? '12301' : 'id, no. or name', onchange: (e) => { R.filter[key] = e.target.value.trim(); C.refresh(); } })))),
      trains.length ? trains.map((t) => h('div', { class: 'rs-vtrain' }, h('h4', {}, t ? `Train ${t}` : 'No train number'),
        h('div', { class: 'rs-vgrid' }, byTrain.get(t).sort((a, b) => a.unit_no - b.unit_no).map((u) => h('div', { class: `rs-vcard ${u.vms_online ? '' : 'idle'}` },
          h('div', { class: 'hd' }, h('span', { class: `rs-dot ${u.online ? 'on' : ''}` }), h('b', {}, u.name), h('span', { class: 'muted' }, `M${String(u.unit_no).padStart(2, '0')}`)),
          h('div', { class: 'st' }, u.vms_online ? badge('VMS ready', 'green') : u.remote_ready ? badge('not connected', 'grey') : badge('old bridge', 'amber'), h('span', { class: 'muted' }, u.online ? `seen ${ago(u.last_seen)}` : 'offline')),
          h('button', { class: 'btn primary', disabled: !u.vms_online, title: u.vms_online ? 'Open this M-NVR\'s VMS' : 'The M-NVR must be connected to the CMS', onclick: () => C.openVms(u.id) }, C.ic('eye', 14), ' Open VMS')))))) : h('div', { class: 'nt-card' }, h('div', { class: 'nt-empty' }, 'No M-NVR matches.')));
  }

  V.remote = async () => {
    if (!R.meta) R.meta = await api('/remote/catalog');
    const tabs = [...(C.isAdmin() ? [['change', 'Change settings'], ['history', 'Push history']] : []), ['vms', 'Open VMS']];
    if (!R.tab || !tabs.find((t) => t[0] === R.tab)) R.tab = tabs[0][0];
    R.units = await api('/remote/targets' + qs({ zone_id: S.params.zone_id, train: R.filter.train, mnvr: R.filter.mnvr }));
    const body = R.tab === 'change' ? changeTab() : R.tab === 'history' ? await historyTab() : vmsTab();
    return h('div', { class: 'remote' },
      h('div', { class: 'nt-top' }, h('div', { class: 'rs-title' }, h('div', {}, h('h2', {}, 'Remote settings & VMS'), h('p', { class: 'nt-lead' }, 'Change the settings of many M-NVRs at once, exactly as the VMS does, or open one M-NVR\'s VMS - from here, whatever the train is doing.')), C.zoneSelect())),
      C.chips(tabs, R.tab, (id) => { R.tab = id; C.refresh(); }),
      R.meta.vms && !R.meta.vms.enabled && R.tab === 'vms' ? h('div', { class: 'nt-warn' }, 'Remote VMS access is not switched on: set VMS_PROXY_PORTS (for example 7200-7299) in config/control-room.conf, open those ports in the firewall and restart the CMS.') : null,
      h('div', { class: 'mt' }, body));
  };

  // keep the history and an open push up to date while units report
  setInterval(() => { if (S.view === 'remote' && R.tab === 'history' && !document.querySelector('dialog[open]')) C.refresh({ live: true }); if (S.drawer && String(S.drawer.id).startsWith('push-')) C.reloadDrawer(); }, 5000);
})();
