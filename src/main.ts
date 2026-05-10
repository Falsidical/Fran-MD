import { marked } from 'marked';
import { markedHighlight } from 'marked-highlight';
import hljs from 'highlight.js';
import DOMPurify from 'dompurify';

// ── Types ─────────────────────────────────────────────────────
interface RecentFile {
  path: string;
  name: string;
}

type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type OpenDialogFn = (opts: { filters: { name: string; extensions: string[] }[]; multiple: boolean }) => Promise<string | null>;
type ListenFn = (event: string, cb: (e: { payload: unknown }) => void) => Promise<() => void>;

// ── Tauri bridge ──────────────────────────────────────────────
let invoke: InvokeFn;
let openDialog: OpenDialogFn;
let tauriListen: ListenFn;

async function initTauri(): Promise<void> {
  try {
    const core = await import('@tauri-apps/api/core');
    const dialog = await import('@tauri-apps/plugin-dialog');
    const event = await import('@tauri-apps/api/event');
    invoke = core.invoke as InvokeFn;
    openDialog = dialog.open as OpenDialogFn;
    tauriListen = event.listen as ListenFn;
  } catch {
    const t = (window as Window & { __TAURI__?: Record<string, Record<string, unknown>> }).__TAURI__;
    invoke = (t?.core?.invoke ?? t?.tauri?.invoke) as InvokeFn;
    openDialog = t?.dialog?.open as OpenDialogFn;
    tauriListen = t?.event?.listen as ListenFn;
  }

  if (!invoke) throw new Error('Tauri bridge not found. Run this inside a Tauri window.');

  if (tauriListen) {
    await tauriListen('open-file', (e) => {
      if (typeof e.payload === 'string') loadFile(e.payload);
    });
  }
}

// ── Configure marked ──────────────────────────────────────────
marked.use(
  markedHighlight({
    langPrefix: 'hljs language-',
    highlight(code: string, lang: string): string {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext';
      return hljs.highlight(code, { language }).value;
    },
  }),
);

marked.setOptions({ gfm: true, breaks: false });

// ── State ─────────────────────────────────────────────────────
let zoom: number = 100;
let recentFiles: RecentFile[] = loadRecent();
let currentPath: string | null = null;
let isLight: boolean = false;

// ── DOM helpers ───────────────────────────────────────────────
function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Element #${id} not found`);
  return node as T;
}

const openBtn = el<HTMLButtonElement>('open-btn');
const mdOutput = el<HTMLElement>('md-output');
const dropZone = el<HTMLElement>('drop-zone');
const fileNameEl = el<HTMLElement>('file-name');
const filePathEl = el<HTMLElement>('file-path');
const zoomInBtn = el<HTMLButtonElement>('zoom-in');
const zoomOutBtn = el<HTMLButtonElement>('zoom-out');
const zoomLevelEl = el<HTMLElement>('zoom-level');
const toggleTheme = el<HTMLButtonElement>('toggle-theme');
const toggleToc = el<HTMLButtonElement>('toggle-toc');
const tocPanel = el<HTMLElement>('toc-panel');
const tocNav = el<HTMLElement>('toc-nav');
const recentList = el<HTMLUListElement>('recent-list');
const scrollArea = el<HTMLElement>('scroll-area');

// ── File loading ──────────────────────────────────────────────
async function pickFile(): Promise<void> {
  try {
    const selected = await openDialog({
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdx', 'txt'] }],
      multiple: false,
    });
    if (selected) loadFile(selected);
  } catch (e) {
    console.error('Dialog error:', e);
  }
}

async function loadFile(path: string): Promise<void> {
  try {
    const content = (await invoke('read_file', { path })) as string;
    const name = (await invoke('get_file_name', { path })) as string;
    renderMarkdown(content, name, path);
    addRecent(path, name);
    currentPath = path;
  } catch (e) {
    mdOutput.innerHTML = `<p style="color:var(--red)">Error loading file: ${e}</p>`;
    mdOutput.classList.remove('hidden');
    dropZone.classList.add('hidden');
  }
}

// ── Render ────────────────────────────────────────────────────
function renderMarkdown(content: string, name: string, path: string): void {
  const html = DOMPurify.sanitize(marked.parse(content) as string);
  mdOutput.innerHTML = html;

  mdOutput.querySelectorAll<HTMLHeadingElement>('h1,h2,h3,h4,h5,h6').forEach((el, i) => {
    if (!el.id) {
      el.id = `heading-${i}-${el
        .textContent!.toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')}`;
    }
  });

  mdOutput.classList.remove('hidden');
  dropZone.classList.add('hidden');
  fileNameEl.textContent = name;
  filePathEl.textContent = path;
  document.title = `${name} — mdview`;

  buildToc();
  scrollArea.scrollTop = 0;
}

// ── TOC ───────────────────────────────────────────────────────
function buildToc(): void {
  const headings = [...mdOutput.querySelectorAll<HTMLHeadingElement>('h1,h2,h3')];
  if (headings.length < 2) {
    tocPanel.classList.add('hidden');
    return;
  }

  tocNav.innerHTML = headings
    .map((h) => {
      const level = parseInt(h.tagName[1]);
      return `<a href="#${h.id}" data-level="${level}" data-id="${h.id}">${h.textContent}</a>`;
    })
    .join('');

  tocNav.querySelectorAll<HTMLAnchorElement>('a').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById(a.dataset.id!)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
}

const tocObserver = new IntersectionObserver(
  (entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        tocNav.querySelectorAll('a').forEach((a) => a.classList.remove('active'));
        tocNav.querySelector(`[data-id="${entry.target.id}"]`)?.classList.add('active');
      }
    });
  },
  { threshold: 0.2, rootMargin: '-60px 0px -60% 0px' },
);

new MutationObserver(() => {
  mdOutput.querySelectorAll<HTMLHeadingElement>('h1,h2,h3').forEach((h) => tocObserver.observe(h));
}).observe(mdOutput, { childList: true });

// ── Recent files ──────────────────────────────────────────────
function loadRecent(): RecentFile[] {
  try {
    return JSON.parse(localStorage.getItem('mdview-recent') ?? '[]') as RecentFile[];
  } catch {
    return [];
  }
}

function saveRecent(): void {
  localStorage.setItem('mdview-recent', JSON.stringify(recentFiles.slice(0, 12)));
}

function addRecent(path: string, name: string): void {
  recentFiles = recentFiles.filter((f) => f.path !== path);
  recentFiles.unshift({ path, name });
  saveRecent();
  renderRecent();
}

function removeRecent(path: string): void {
  recentFiles = recentFiles.filter((f) => f.path !== path);
  // If the deleted file is currently open, clear the header
  if (currentPath === path) {
    currentPath = null;
    fileNameEl.textContent = 'No file open';
    filePathEl.textContent = '';
    document.title = 'mdview';
    mdOutput.classList.add('hidden');
    dropZone.classList.remove('hidden');
  }
  saveRecent();
  renderRecent();
}

function renderRecent(): void {
  if (!recentFiles.length) {
    recentList.innerHTML = `<li class="recent-empty">No recent files</li>`;
    return;
  }

  recentList.innerHTML = recentFiles
    .map(
      (f) => `
    <li data-path="${f.path}" class="${currentPath === f.path ? 'active' : ''}">
      <div class="recent-body">
        <span class="recent-name">${f.name}</span>
        <span class="recent-path" title="${f.path}">${shortenPath(f.path)}</span>
      </div>
      <button class="recent-delete" data-path="${f.path}" title="Remove from recent">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </li>
  `,
    )
    .join('');

  recentList.querySelectorAll<HTMLLIElement>('li[data-path]').forEach((li) => {
    // Click on the body area → open file
    li.querySelector<HTMLElement>('.recent-body')!.addEventListener('click', () => loadFile(li.dataset.path!));

    // Click on delete button → remove from list
    li.querySelector<HTMLButtonElement>('.recent-delete')!.addEventListener('click', (e) => {
      e.stopPropagation();
      removeRecent(li.dataset.path!);
    });
  });
}

function shortenPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts.length <= 3 ? p : `…/${parts.slice(-2).join('/')}`;
}

// ── Zoom ──────────────────────────────────────────────────────
function setZoom(delta: number): void {
  zoom = Math.max(60, Math.min(200, zoom + delta));
  mdOutput.style.fontSize = `${zoom / 100}rem`;
  mdOutput.style.maxWidth = `${768 * Math.max(1, zoom / 100)}px`;
  zoomLevelEl.textContent = `${zoom}%`;
}

// ── Drag & drop ───────────────────────────────────────────────
scrollArea.addEventListener('dragover', (e: DragEvent) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});
scrollArea.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
scrollArea.addEventListener('drop', async (e: DragEvent) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer?.files[0];
  if (file && /\.(md|markdown|mdx|txt)$/i.test(file.name)) {
    const text = await file.text();
    const filePath = (file as File & { path?: string }).path;
    renderMarkdown(text, file.name, filePath ?? file.name);
    if (filePath) addRecent(filePath, file.name);
  }
});

// ── Bootstrap ─────────────────────────────────────────────────
(async (): Promise<void> => {
  try {
    await initTauri();
  } catch (e) {
    console.error(e);
    fileNameEl.textContent = '⚠ Not running in Tauri';
  }

  openBtn.addEventListener('click', pickFile);
  zoomInBtn.addEventListener('click', () => setZoom(10));
  zoomOutBtn.addEventListener('click', () => setZoom(-10));

  toggleTheme.addEventListener('click', () => {
    isLight = !isLight;
    document.documentElement.classList.toggle('light', isLight);
  });

  toggleToc.addEventListener('click', () => tocPanel.classList.toggle('hidden'));

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey) {
      if (e.key === 'o' || e.key === 'O') {
        e.preventDefault();
        pickFile();
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        setZoom(10);
      }
      if (e.key === '-') {
        e.preventDefault();
        setZoom(-10);
      }
      if (e.key === '0') {
        e.preventDefault();
        zoom = 100;
        setZoom(0);
      }
    }
  });

  renderRecent();
})();
