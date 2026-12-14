/* Automatic desktop layout, built from the phone layout of a place.
   Used when a place has no desktop layout of its own ("Deviate on desktop" off), and as the starting point when Joe turns Deviate on.

   What it copies from Joe's own desktop versions (Antigua, Xela):
   - the place opens with one big full-width photo when the first photo is landscape;
   - photos that sit one per row on the phone are grouped two or three side by side;
   - a 9:16 clip or a portrait goes next to other photos instead of standing alone;
   - a text or quote next to a portrait becomes "photo + text" with that portrait;
   - a lone photo before a text joins the photos after it, and the text follows the row;
   - quotes, texts and photo + text blocks stay where they are, in the phone order.
   Rows are justified (every photo at its own shape), so rows only crop when they would get taller than the screen;
   the grouping avoids those, and avoids rows that get small. */
(function () {
  'use strict';
  const GAP = 8;

  /* all ways to cut a run of photos into rows, keeping their order; the cheapest wins */
  function group(items, W, maxH, first) {
    const n = items.length, best = new Array(n + 1).fill(Infinity), how = new Array(n + 1);
    best[0] = 0;
    const ideal = Math.min(maxH * .78, W * .46);
    for (let i = 0; i < n; i++) {
      if (best[i] === Infinity) continue;
      for (let k = 1; k <= Math.min(4, n - i); k++) {
        const c = items.slice(i, i + k);
        const sum = c.reduce((a, x) => a + x.ar, 0);
        const opts = [];
        /* side by side: height follows from the shapes */
        const h = (W - GAP * (k - 1)) / sum;
        let cost = Math.pow((h - ideal) / ideal, 2) * 10;
        if (h > maxH) cost += 6 + (h - maxH) / maxH * 30;     /* would crop top and bottom */
        if (h < ideal * .62) cost += 8;                          /* too small to enjoy */
        if (k === 1) {
          const p = c[0];
          if (p.ar >= 1.7 && h <= maxH * 1.08) cost -= .5;       /* panoramas and wide clips look good alone */
          else if (p.ar < 1) cost += 7;                          /* a lone portrait leaves empty sides */
          else cost += 2.5;
        }
        if (k === 4) cost += 2.5;
        opts.push({t: 'row', cost});
        /* the very first landscape photo opens the place full width, like Joe does */
        if (k === 1 && first && i === 0 && c[0].ar >= 1.3 && !c[0].video) opts.push({t: 'full', cost: -4});
        /* three photos: one big and two stacked, when that is the calmer fit */
        if (k === 3) {
          const k2 = 1 / c[1].ar + 1 / c[2].ar, H = (W - GAP + GAP / k2) / (c[0].ar + 1 / k2);
          let m = Math.pow((H - ideal * 1.15) / ideal, 2) * 10 + .8;
          if (H > maxH) m += 6 + (H - maxH) / maxH * 30;
          opts.push({t: 'mosaic', cost: m});
        }
        for (const o of opts) {
          const v = best[i] + o.cost + 1;   /* +1 per block: fewer, fuller rows */
          if (v < best[i + k]) { best[i + k] = v; how[i + k] = {from: i, t: o.t}; }
        }
      }
    }
    const out = [];
    out.cost = best[n];
    for (let j = n; j > 0; j = how[j].from) out.unshift({t: how[j].t, items: items.slice(how[j].from, j)});
    return out;
  }

  /* blocks: the phone blocks in order. info(hash) -> {w, h, video} or null. W: content width, maxH: the tallest a row may be */
  window.autoDesktop = function (blocks, info, W, maxH) {
    const out = [];
    let pool = [], held = [], firstDone = false, side = 'left', n = 0;
    const id = base => 'auto-' + base + '-' + (n++);
    const item = h => { const p = h && info(h); return p ? {h, ar: p.w / p.h, video: !!p.video} : null; };
    const flush = () => {
      if (!pool.length) return;
      for (const g of group(pool, W, maxH, !firstDone)) {
        const p = g.items.map(x => x.h);
        if (g.t === 'full') out.push({id: id('full'), t: 'full', p});
        else if (g.t === 'mosaic') { out.push({id: id('mosaic'), t: 'mosaic', p, side}); side = side === 'left' ? 'right' : 'left'; }
        else out.push({id: id('row'), t: p.length === 1 ? 'single' : 'row', p});
      }
      firstDone = true; pool = [];
      out.push(...held); held = [];
    };
    const isPhotos = b => b && ['single', 'tall', 'row', 'mosaic', 'full'].includes(b.t) && (b.p || []).some(h => item(h));
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (['single', 'tall', 'row', 'mosaic', 'full'].includes(b.t)) {
        (b.p || []).map(item).filter(Boolean).forEach(x => pool.push(x));
        continue;
      }
      if ((b.t === 'text' || b.t === 'quote') && ((b.h || '') + (b.b || '')).trim()) {
        const len = ((b.h || '') + ' ' + (b.b || '')).trim().length;
        /* a portrait right before (or right after) the text goes beside it */
        let pick = null;
        const last = pool[pool.length - 1];
        /* ...unless taking it away leaves the other photos badly grouped */
        if (len <= 320 && last && last.ar < 1 && !last.video &&
            (pool.length === 1 || group(pool.slice(0, -1), W, maxH, !firstDone).cost <= group(pool, W, maxH, !firstDone).cost + 2)) pick = pool.pop();
        else if (len <= 320) {
          const nb = blocks[i + 1], nx = nb && ['single', 'tall'].includes(nb.t) && item((nb.p || [])[0]);
          if (nx && nx.ar < 1 && !nx.video) { pick = nx; blocks = blocks.slice(); blocks[i + 1] = {...nb, p: []}; }
        }
        if (pick) {
          flush();
          out.push({id: b.id, t: 'photo-text', p: [pick.h], side, h: b.h || '', b: b.t === 'quote' ? '' : b.b || ''}); side = side === 'left' ? 'right' : 'left';
          firstDone = true;
          continue;
        }
      }
      /* one lone photo before a text: let it join the photos after the text (the text follows the row), like Joe does */
      if (b.t !== 'photo-text' && pool.length === 1 && pool[0].ar < 1.7 && !held.length && isPhotos(blocks[i + 1])) { held.push(b); continue; }
      flush();
      out.push(b);
    }
    flush();
    /* a photo left alone next to a photo + text joins it: portraits up to three beside the text, a landscape or clip as the second */
    for (let i = 0; i < out.length; i++) {
      const b = out[i], x = b.t === 'single' && item(b.p[0]);
      if (!x || x.ar >= 1.7) continue;
      const tl = o => ((o.h || '') + ' ' + (o.b || '')).trim().length;
      /* a landscape alone would be cut to the screen's height: beside a short text it shows whole */
      const fits = o => o && o.t === 'photo-text' && (o.p || []).length && (x.ar < 1.3 && !x.video ? o.p.length < 3 : o.p.length === 1 && tl(o) <= 220);
      const nb = [out[i - 1], out[i + 1]].find(fits);
      if (!nb) continue;
      if (nb === out[i + 1]) nb.p = [b.p[0], ...nb.p]; else nb.p = [...nb.p, b.p[0]];
      out.splice(i, 1); i--;
    }
    /* two portraits side by side are taller than the screen: put them beside the text that follows (or precedes) them instead */
    for (let i = 0; i < out.length; i++) {
      const b = out[i];
      if (b.t !== 'row' || b.p.length !== 2) continue;
      const it = b.p.map(item); if (it.some(x => !x || x.video)) continue;
      if ((W - GAP) / (it[0].ar + it[1].ar) <= maxH * 1.02) continue;
      const nb = [out[i + 1], out[i - 1]].find(o => o && (o.t === 'text' || o.t === 'quote') && ((o.h || '') + ' ' + (o.b || '')).trim().length <= 260);
      if (!nb) continue;
      const j = out.indexOf(nb);
      out[j] = {id: nb.id, t: 'photo-text', p: b.p, side, h: nb.h || '', b: nb.t === 'quote' ? '' : nb.b || ''}; side = side === 'left' ? 'right' : 'left';
      out.splice(i, 1); i--;
    }
    return out;
  };
})();
