// Phone-width safety net for layouts written for a desktop monitor (UI only — no app logic).
//
// mobile.css handles the common patterns by MUI class name. What CSS cannot know is whether a
// given flex row *actually* runs off a phone screen: a search box + icon button must stay on one
// line, but a toolbar of six buttons or a row of date pickers must wrap. This watcher measures
// instead of guessing: on phones only, after the DOM settles, it finds horizontal flex rows that
// overflow their own box (outside an intentional scroll area such as a table or tab strip) and
// tags them `data-m-wrap`; blocks with a fixed width wider than their parent get `data-m-fit`.
// mobile.css gives those attributes their meaning inside its max-width media query only, so on a
// desktop / laptop screen the attributes are inert and nothing changes.

export const PHONE_QUERY = '(max-width: 767.98px)';

// Never rearrange the internals of these: they lay themselves out deliberately.
const SKIP_INSIDE = [
  '.MuiInputBase-root', '.MuiButtonBase-root', '.MuiTabs-root', '.MuiToolbar-root', '.MuiChip-root',
  '.MuiTableHead-root', '.MuiTableRow-root', '.MuiSlider-root', '.MuiPagination-root', '.MuiTablePagination-root',
  '.MuiAppBar-root', '.recharts-wrapper', '[data-m-keep]',
].join(',');

const ROOTS = 'main, .MuiDialog-paper, .MuiDrawer-paperAnchorRight';

const scrollsSideways = (style) => style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'hidden';

// True when an ancestor (below the root) is itself a horizontal scroller — overflow there is meant.
// (overflow: hidden is not: cards use it for rounded corners, and it silently clips the overflow.)
function insideScroller(el, root) {
  for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
    const { overflowX } = getComputedStyle(p);
    if (overflowX === 'auto' || overflowX === 'scroll') return true;
  }
  return false;
}

function fitPass() {
  let changed = 0;
  document.querySelectorAll(ROOTS).forEach((root) => {
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      // Cheap test first: only elements whose content is wider than their box are candidates.
      if (el.scrollWidth <= el.clientWidth + 1 || el.clientWidth === 0) continue;
      if (el.hasAttribute('data-m-wrap') || el.closest(SKIP_INSIDE)) continue;
      const style = getComputedStyle(el);
      if (scrollsSideways(style)) continue; // an intentional scroll area
      if (el.tagName === 'TABLE' || el.tagName === 'TBODY' || el.tagName === 'TR' || el.tagName === 'TD' || el.tagName === 'TH') continue;
      if (insideScroller(el, root)) continue;

      const isFlex = style.display === 'flex' || style.display === 'inline-flex';
      if (isFlex && style.flexDirection.startsWith('row') && style.flexWrap === 'nowrap') {
        el.setAttribute('data-m-wrap', '');
        changed += 1;
        continue;
      }
      if (style.display === 'grid' || style.display === 'inline-grid') {
        // Columns stay as designed (Rx grids etc.); the cells just may shrink below their
        // content's min width (a bold select value was pushing a column past the card edge).
        if (!el.hasAttribute('data-m-grid')) { el.setAttribute('data-m-grid', ''); changed += 1; }
        continue;
      }
      // A block whose fixed-width child is wider than it: cap that child at the container width.
      const limit = el.getBoundingClientRect().right + 1;
      for (const child of el.children) {
        if (child.hasAttribute('data-m-fit') || /^(TABLE|svg|CANVAS|IMG)$/i.test(child.tagName)) continue;
        if (child.getBoundingClientRect().right > limit) {
          child.setAttribute('data-m-fit', '');
          changed += 1;
        }
      }
    }
  });
  return changed;
}

let installed = false;

export function installMobileFit() {
  if (installed || typeof window === 'undefined' || !window.matchMedia || typeof MutationObserver === 'undefined') return;
  installed = true;
  const mq = window.matchMedia(PHONE_QUERY);
  let timer = 0;

  const run = () => {
    timer = 0;
    if (!mq.matches) return;
    try {
      // Wrapping a row can expose an overflowing child row: a few passes settle it.
      for (let pass = 0; pass < 4 && fitPass() > 0; pass += 1) { /* keep fitting */ }
    } catch { /* a layout read failed mid-render: the next mutation retries */ }
  };
  const schedule = () => {
    if (!mq.matches) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, 250);
  };

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', schedule, { passive: true });
  if (mq.addEventListener) mq.addEventListener('change', schedule);
  schedule();
}
