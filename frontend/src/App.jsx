import { useState, useEffect, useRef } from 'react';
import {
  authFetch, apiUrl,
  sbListFolders, sbListRecipes, sbGetRecipe,
  sbDeleteRecipe, sbUpdateRecipeTitle, sbMoveRecipe, sbBatchMoveRecipes, sbBatchDeleteRecipes,
  sbCreateFolder, sbRenameFolder, sbDeleteFolder, sbReorderFolders,
} from './api';
import { supabase } from './supabase';
import { DndContext, PointerSensor, TouchSensor, useSensor, useSensors, closestCenter } from '@dnd-kit/core';
import { SortableContext, useSortable, arrayMove, horizontalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

// iOS 独立 web app 模式下，position:fixed 的弹层若不锁定 body 滚动，
// 会按打开前的滚动位置错位渲染，导致弹窗要往下翻很久才能看到。
function useBodyScrollLock() {
  useEffect(() => {
    const scrollY = window.scrollY;
    const body = document.body;
    const prevPosition = body.style.position;
    const prevTop = body.style.top;
    const prevWidth = body.style.width;
    body.style.position = 'fixed';
    body.style.top = `-${scrollY}px`;
    body.style.width = '100%';
    return () => {
      body.style.position = prevPosition;
      body.style.top = prevTop;
      body.style.width = prevWidth;
      window.scrollTo(0, scrollY);
    };
  }, []);
}

function SortableFolderPill({ folder, active, onSelect, onShare, onRename, onRemove }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: folder.id, disabled: !folder.isOwner });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    touchAction: folder.isOwner ? 'none' : 'auto',
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`folder-pill ${active ? 'active' : ''}`}
      onClick={() => onSelect(folder.id)}
      {...(folder.isOwner ? attributes : {})}
      {...(folder.isOwner ? listeners : {})}
    >
      <span>{folder.name}</span>
      {folder.memberCount > 0 && <span className="badge">共享 {folder.memberCount}</span>}
      {!folder.isOwner && <span className="badge">受邀</span>}
      {active && folder.isOwner && (
        <span className="folder-actions" onPointerDown={(e) => e.stopPropagation()}>
          <button onClick={(e) => { e.stopPropagation(); onShare(folder); }} title="分享">⇪</button>
          <button onClick={(e) => onRename(folder, e)} title="改名">✎</button>
          <button onClick={(e) => onRemove(folder, e)} title="删除">✕</button>
        </span>
      )}
    </div>
  );
}

const XHS_URL_RE = /https?:\/\/(?:[\w-]+\.)*(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn)\/[^\s　-〿＀-￯，。！？【】「」『』〔〕()（）]+/i;
const extractXhsUrl = (t) => (t && t.match(XHS_URL_RE)?.[0]) || '';

// Newly-extracted recipes mirror covers into Supabase Storage at save time,
// so this is a pass-through. Old XHS URLs are routed through wsrv as a
// graceful fallback until the backfill completes.
const cdnImg = (url) => url;

const fallbackViaProxy = (e, originalUrl) => {
  if (!originalUrl) return;
  const el = e.currentTarget;
  if (el.dataset.fallback === '1') return;
  el.dataset.fallback = '1';
  const u = originalUrl.replace(/^https?:\/\//, '');
  el.src = `https://wsrv.nl/?url=${encodeURIComponent(u)}`;
};

function Login() {
  const [email, setEmail] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  const signInOAuth = async (provider) => {
    await supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: window.location.origin },
    });
  };

  const sendMagicLink = async (e) => {
    e.preventDefault();
    setError('');
    if (!email.trim()) return;
    setSending(true);
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: { emailRedirectTo: window.location.origin },
    });
    setSending(false);
    if (error) setError(error.message);
    else setSent(true);
  };

  return (
    <div className="app">
      <div className="solo">
        <div className="solo-plates" aria-hidden="true"><span /><span /><span /></div>
        <h1>MyRedRecipe</h1>
        <p>把小红书上收藏的菜谱，整理成自己的食谱库。</p>
        <div className="solo-form">
          {sent ? (
            <p className="banner success" style={{ margin: 0 }}>
              登录链接已发到 <strong>{email}</strong>，去邮箱点开即可登录。
            </p>
          ) : (
            <form onSubmit={sendMagicLink} className="solo-form" style={{ maxWidth: 'none' }}>
              <input
                type="email"
                className="input"
                placeholder="邮箱"
                aria-label="邮箱"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
              <button type="submit" className="btn primary" disabled={sending}>
                {sending ? '发送中…' : '发送登录链接'}
              </button>
              {error && <p className="banner error" style={{ margin: 0 }}>{error}</p>}
            </form>
          )}
          <div className="or">或</div>
          <button className="btn" onClick={() => signInOAuth('google')}>使用 Google 登录</button>
          <button className="btn" onClick={() => signInOAuth('github')}>使用 GitHub 登录</button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  if (authLoading) return <div className="app"><p className="empty">加载中…</p></div>;

  const inviteMatch = window.location.pathname.match(/^\/invite\/([^/?#]+)/);
  if (inviteMatch) return <InvitePage token={inviteMatch[1]} session={session} />;

  const planInviteMatch = window.location.pathname.match(/^\/plan-invite\/([^/?#]+)/);
  if (planInviteMatch) return <PlanInvitePage token={planInviteMatch[1]} session={session} />;

  if (!session) return <Login />;
  return <Main session={session} />;
}

function InvitePage({ token, session }) {
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState(null);
  const [accepting, setAccepting] = useState(false);

  useEffect(() => {
    fetch(apiUrl(`/api/invites/${token}`))
      .then(r => r.json().then(d => ({ ok: r.ok, d })))
      .then(({ ok, d }) => ok ? setInvite(d.invite) : setError(d.error || '邀请无效'));
  }, [token]);

  const accept = async () => {
    if (!session) {
      await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.href },
      });
      return;
    }
    setAccepting(true);
    try {
      const res = await authFetch(`/api/invites/${token}/accept`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加入失败');
      localStorage.setItem('activeFolder', data.folderId);
      window.location.replace('/');
    } catch (e) { setError(e.message); setAccepting(false); }
  };

  return (
    <div className="app">
      <div className="solo">
        <h1 className="small">食谱共享邀请</h1>
        {error && <p className="banner error">{error}</p>}
        {!error && !invite && <p className="empty">加载中…</p>}
        {invite && (
          <>
            <p>
              有人邀请你加入文件夹 <strong>「{invite.folderName || '(未命名)'}」</strong>
              ,权限为 <strong>{invite.role === 'editor' ? '可编辑' : '只读'}</strong>。
            </p>
            <button className="btn primary" onClick={accept} disabled={accepting}>
              {accepting ? '加入中…' : session ? '加入文件夹' : '使用 Google 登录并加入'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function PlanInvitePage({ token, session }) {
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState(null);
  const [accepting, setAccepting] = useState(false);

  useEffect(() => {
    fetch(apiUrl(`/api/plan-invites/${token}`))
      .then(r => r.json().then(d => ({ ok: r.ok, d })))
      .then(({ ok, d }) => ok ? setInvite(d.invite) : setError(d.error || '邀请无效'));
  }, [token]);

  const accept = async () => {
    if (!session) {
      await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.href },
      });
      return;
    }
    setAccepting(true);
    try {
      const res = await authFetch(`/api/plan-invites/${token}/accept`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加入失败');
      window.location.replace('/');
    } catch (e) { setError(e.message); setAccepting(false); }
  };

  return (
    <div className="app">
      <div className="solo">
        <h1 className="small">做菜计划共享邀请</h1>
        {error && <p className="banner error">{error}</p>}
        {!error && !invite && <p className="empty">加载中…</p>}
        {invite && (
          <>
            <p>
              <strong>{invite.ownerName || invite.ownerEmail || '某用户'}</strong> 邀请你
              {invite.dates && invite.dates.length > 0 ? (
                <>
                  查看 <strong>{new Date(invite.dates[0] + 'T00:00:00').getMonth() + 1}月{new Date(invite.dates[0] + 'T00:00:00').getDate()}日
                  {invite.dates.length > 1 ? (
                    invite.dates.length === new Date(invite.dates[invite.dates.length - 1]).getDate() - new Date(invite.dates[0]).getDate() + 1 ? (
                      <>–{new Date(invite.dates[invite.dates.length - 1] + 'T00:00:00').getMonth() + 1}月{new Date(invite.dates[invite.dates.length - 1] + 'T00:00:00').getDate()}日</>
                    ) : (
                      <>等 {invite.dates.length} 天</>
                    )
                  ) : null}</strong> 的做菜计划
                </>
              ) : (
                <>查看他们的做菜计划</>
              )}
              ,权限为 <strong>{invite.role === 'editor' ? '可编辑' : '只读'}</strong>。
            </p>
            <button className="btn primary" onClick={accept} disabled={accepting}>
              {accepting ? '加入中…' : session ? '加入计划' : '使用 Google 登录并加入'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function useCart() {
  const [ids, setIds] = useState(() => {
    try { return JSON.parse(localStorage.getItem('cart') || '[]'); } catch { return []; }
  });
  useEffect(() => { localStorage.setItem('cart', JSON.stringify(ids)); }, [ids]);
  return {
    ids,
    count: ids.length,
    has: (id) => ids.includes(id),
    toggle: (id) => setIds((p) => p.includes(id) ? p.filter(x => x !== id) : [...p, id]),
    remove: (id) => setIds((p) => p.filter(x => x !== id)),
    clear: () => setIds([]),
  };
}

function Main({ session }) {
  const [tab, setTab] = useState('extract');
  const [recipes, setRecipes] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [folders, setFolders] = useState([]);
  const [activeFolder, setActiveFolder] = useState(() => localStorage.getItem('activeFolder') || null);
  const [cartOpen, setCartOpen] = useState(false);
  const [clipInvite, setClipInvite] = useState(null);
  const cart = useCart();

  const loadFolders = async () => {
    const list = await sbListFolders(session.user.id);
    setFolders(list);
    if (list.length > 0 && (!activeFolder || !list.find(f => f.id === activeFolder))) {
      setActiveFolder(list[0].id);
    }
  };

  const loadList = async (folderId) => {
    setLoadingList(true);
    try {
      const target = folderId !== undefined ? folderId : activeFolder;
      setRecipes(await sbListRecipes(target));
    } finally { setLoadingList(false); }
  };

  useEffect(() => { loadFolders(); }, []);
  useEffect(() => {
    if (activeFolder) localStorage.setItem('activeFolder', activeFolder);
    loadList();
  }, [activeFolder]);
  useEffect(() => {
    const handlePaste = (e) => {
      const text = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      const planMatch = text.match(/\/plan-invite\/([^/?#\s]+)/);
      const recipeMatch = text.match(/\/invite\/([^/?#\s]+)/);
      if (planMatch) {
        setClipInvite({ token: planMatch[1], type: 'plan' });
      } else if (recipeMatch) {
        setClipInvite({ token: recipeMatch[1], type: 'recipe' });
      }
    };
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, []);

  const onExtracted = () => { loadList(); setTimeout(() => setTab('library'), 600); };
  const signOut = () => supabase.auth.signOut();
  const userName = session.user.user_metadata?.name || session.user.email;

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <h1>MyRedRecipe</h1>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span className="count">{userName}</span>
            <button className="btn ghost tiny" onClick={signOut}>退出</button>
          </div>
        </div>
        <div className="tabs">
          <button className={`tab ${tab === 'extract' ? 'active' : ''}`} onClick={() => setTab('extract')}>提取</button>
          <button className={`tab ${tab === 'library' ? 'active' : ''}`} onClick={() => setTab('library')}>我的食谱</button>
          <button className={`tab ${tab === 'plan' ? 'active' : ''}`} onClick={() => setTab('plan')}>计划</button>
          <button className={`tab ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>记录</button>
        </div>
      </header>

      <main>
        {tab === 'extract' && (
          <div>
            <div className="section-head">
              <h2>提取一道食谱</h2>
            </div>
            <Extract folders={folders} activeFolder={activeFolder} onExtracted={onExtracted} />
          </div>
        )}
        {tab === 'library' && (
          <div>
            <FolderBar
              folders={folders}
              setFolders={setFolders}
              active={activeFolder}
              setActive={setActiveFolder}
              reload={loadFolders}
              userId={session.user.id}
            />
            <Library
              recipes={recipes}
              loading={loadingList}
              reload={loadList}
              folders={folders}
              activeFolder={activeFolder}
              session={session}
              cart={cart}
            />
          </div>
        )}
        {tab === 'plan' && (
          <div>
            <PlanView cart={cart} mode="plan" session={session} folders={folders} />
          </div>
        )}
        {tab === 'history' && (
          <div>
            <PlanView cart={cart} mode="history" session={session} folders={folders} />
          </div>
        )}
      </main>

      {cart.count > 0 && (
        <button className="cart-fab" onClick={() => setCartOpen(true)}>
          菜单 <span className="cart-count">{cart.count}</span>
        </button>
      )}
      {cartOpen && <CartDrawer cart={cart} onClose={() => setCartOpen(false)} />}
      {clipInvite && (
        <InviteClipboardModal
          token={clipInvite.token}
          type={clipInvite.type}
          onClose={() => setClipInvite(null)}
        />
      )}
    </div>
  );
}

function InviteClipboardModal({ token, type, onClose }) {
  useBodyScrollLock();
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [info, setInfo] = useState(null);

  useEffect(() => {
    const endpoint = type === 'plan' ? `/api/plan-invites/${token}` : `/api/invites/${token}`;
    authFetch(endpoint)
      .then(r => r.json())
      .then(d => setInfo(d.invite || d))
      .catch(() => {});
  }, [token]);

  const accept = async () => {
    setLoading(true);
    try {
      const endpoint = type === 'plan'
        ? `/api/plan-invites/${token}/accept`
        : `/api/invites/${token}/accept`;
      await authFetch(endpoint, { method: 'POST' });
      setDone(true);
      setTimeout(() => window.location.replace('/'), 1200);
    } catch (e) {
      alert('加入失败：' + e.message);
      setLoading(false);
    }
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          <h2>{type === 'plan' ? '做菜计划邀请' : '食谱库邀请'}</h2>
        </div>
        <div className="sheet-body" style={{ gap: 16 }}>
          {info && (
            <div className="info-box">
              <div style={{ fontWeight: 600 }}>{info.ownerName || info.ownerEmail || '未知用户'}</div>
              <div className="muted" style={{ marginTop: 2 }}>{info.role === 'editor' ? '可编辑' : '只读'}</div>
            </div>
          )}
          {done ? (
            <div className="banner success" style={{ margin: 0, textAlign: 'center' }}>已加入</div>
          ) : (
            <div className="row">
              <button className="btn primary grow" onClick={accept} disabled={loading}>
                {loading ? '加入中…' : '接受邀请'}
              </button>
              <button className="btn ghost grow" onClick={onClose}>忽略</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function CartDrawer({ cart, onClose }) {
  useBodyScrollLock();
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState('list');
  const [checked, setChecked] = useState({});
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all(cart.ids.map(id => sbGetRecipe(id).catch(() => null)))
      .then(rs => { if (!cancelled) { setItems(rs.filter(Boolean)); setLoading(false); } });
    return () => { cancelled = true; };
  }, [cart.ids.join(',')]);

  const grouped = (() => {
    const map = new Map();
    for (const r of items) {
      for (const ing of r.ingredients || []) {
        const key = (ing.name || '').trim();
        if (!key) continue;
        if (!map.has(key)) map.set(key, { name: key, parts: [] });
        map.get(key).parts.push({ amount: ing.amount, notes: ing.notes, from: r.title });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  })();

  const formatPart = (p) => {
    let s = p.amount || '';
    if (p.notes) s += s ? `（${p.notes}）` : `（${p.notes}）`;
    return `${s} - ${p.from}`;
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(grouped.map(g => g.name).join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" style={{ maxWidth: 560 }} onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          <h2>{view === 'list' ? '今日菜单' : '食材清单'}</h2>
        </div>

        <div className="sheet-body">
          {loading ? (
            <p className="empty">加载中…</p>
          ) : view === 'list' ? (
            <>
              <div className="block">
                <div className="ing-list">
                  {items.length === 0 && <p className="empty inline">菜单是空的</p>}
                  {items.map((r) => (
                    <div key={r.id} className="ing">
                      <div className="lead">
                        {r.coverImage && (
                          <img className="plate md" src={cdnImg(r.coverImage)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
                            onError={(e) => fallbackViaProxy(e, r.coverImage)} />
                        )}
                        <span className="name">{r.title || '未命名'}</span>
                      </div>
                      <button className="btn ghost tiny" onClick={() => cart.remove(r.id)}>移除</button>
                    </div>
                  ))}
                </div>
              </div>
              <div className="actions">
                <button className="btn primary" onClick={() => setView('groceries')} disabled={items.length === 0}>
                  生成食材清单
                </button>
                <button className="btn danger" onClick={() => { cart.clear(); onClose(); }} disabled={items.length === 0}>
                  清空菜单
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="block">
                <div className="ing-list">
                  {grouped.map((g) => (
                    <div key={g.name} className={`ing pickable ${checked[g.name] ? 'done' : ''}`} onClick={() => setChecked(c => ({ ...c, [g.name]: !c[g.name] }))}>
                      <span className={`check ${checked[g.name] ? 'on' : ''}`}>{checked[g.name] ? '✓' : ''}</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <span className="name">{g.name}</span>
                        <span className="notes">
                          {g.parts.length === 1
                            ? `${g.parts[0].amount || '适量'}${g.parts[0].notes ? '（' + g.parts[0].notes + '）' : ''}`
                            : g.parts.map(p => `${p.amount || '适量'} (${p.from})`).join(' + ')}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="actions">
                <button className="btn primary" onClick={copy}>{copied ? '已复制' : '复制清单'}</button>
                <button className="btn ghost" onClick={() => setView('list')}>返回菜单</button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const formatDateLabel = (iso) => {
  const today = todayISO();
  const d = new Date(iso + 'T00:00:00');
  const t = new Date(today + 'T00:00:00');
  const diff = Math.round((d - t) / 86400000);
  const wd = ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()];
  let label;
  if (diff === 0) label = '今天';
  else if (diff === 1) label = '明天';
  else if (diff === -1) label = '昨天';
  else if (diff > 1 && diff < 7) label = `${diff} 天后`;
  else if (diff < -1 && diff > -7) label = `${-diff} 天前`;
  else label = `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${label} ${wd}`;
};
const formatFullDate = (iso) => {
  const d = new Date(iso + 'T00:00:00');
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};
const isoFor = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const weekdayShort = (iso) => ['日','一','二','三','四','五','六'][new Date(iso + 'T00:00:00').getDay()];
const weekdayLong = (iso) => '周' + weekdayShort(iso);
const relativeLabel = (iso) => {
  const d = new Date(iso + 'T00:00:00');
  const t = new Date(todayISO() + 'T00:00:00');
  const diff = Math.round((d - t) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === -1) return '昨天';
  if (diff > 1) return `${diff} 天后`;
  return `${-diff} 天前`;
};
const monthDayLabel = (iso) => {
  const d = new Date(iso + 'T00:00:00');
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};

function startOfMonth(year, month) { return new Date(year, month, 1); }
function buildMonthGrid(year, month) {
  // returns array of ISO date strings for a 6-row x 7-col grid covering the month, padded with prev/next month days
  const first = startOfMonth(year, month);
  const startWeekday = first.getDay(); // 0 sun
  const start = new Date(first);
  start.setDate(start.getDate() - startWeekday);
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    cells.push({ iso: isoFor(d), inMonth: d.getMonth() === month });
  }
  return cells;
}

function parseMinutes(s) {
  if (!s) return 0;
  let mins = 0;
  const h = String(s).match(/(\d+(?:\.\d+)?)\s*(小时|h|hour)/i);
  const m = String(s).match(/(\d+)\s*(分|min)/i);
  if (h) mins += Math.round(parseFloat(h[1]) * 60);
  if (m) mins += parseInt(m[1]);
  if (!h && !m) {
    const n = parseInt(String(s));
    if (!isNaN(n)) mins = n;
  }
  return mins;
}

function HeatMap({ plans }) {
  // 12 weeks ending today, oldest column on the left.
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const offsetSinceMonday = (today.getDay() + 6) % 7; // monday=0
  const lastMon = new Date(today); lastMon.setDate(today.getDate() - offsetSinceMonday);
  const startMon = new Date(lastMon); startMon.setDate(lastMon.getDate() - 7 * 11);

  const workloadByDate = {};
  for (const p of plans) {
    if (!p.cooked) continue;
    const r = p.recipe || {};
    // 优先用 AI 评估的 effortMinutes × (1 + difficulty * 0.3),其次回退到解析 cookTime。
    let w;
    if (Number.isInteger(r.effortMinutes)) {
      const diffMult = Number.isInteger(r.difficulty) ? (1 + r.difficulty * 0.3) : 1;
      w = r.effortMinutes * diffMult;
    } else {
      w = parseMinutes(r.cookTime);
    }
    workloadByDate[p.date] = (workloadByDate[p.date] || 0) + w;
  }

  const cells = [];
  for (let w = 0; w < 12; w++) {
    const col = [];
    for (let d = 0; d < 7; d++) {
      const cell = new Date(startMon);
      cell.setDate(cell.getDate() + w * 7 + d);
      const iso = isoFor(cell);
      const mins = workloadByDate[iso] || 0;
      const future = cell > today;
      let level = 0;
      if (mins >= 120) level = 4;
      else if (mins >= 60) level = 3;
      else if (mins >= 30) level = 2;
      else if (mins > 0) level = 1;
      col.push({ iso, mins, level, future });
    }
    cells.push(col);
  }

  const monthLabels = cells.map((col, i) => {
    const d = new Date(col[0].iso + 'T00:00:00');
    if (i === 0) return `${d.getMonth() + 1}月`;
    const prev = new Date(cells[i - 1][0].iso + 'T00:00:00');
    return prev.getMonth() !== d.getMonth() ? `${d.getMonth() + 1}月` : '';
  });

  return (
    <div className="heatmap">
      <div className="heatmap-row">
        <div className="heatmap-row-label" />
        {monthLabels.map((m, i) => <div key={i} className="heatmap-month">{m}</div>)}
      </div>
      {[0, 1, 2, 3, 4, 5, 6].map((d) => (
        <div key={d} className="heatmap-row">
          <div className="heatmap-row-label">{d % 2 === 1 ? ['','一','','三','','五',''][d] : ''}</div>
          {cells.map((col, w) => {
            const c = col[d];
            return (
              <div
                key={w}
                className={`heatmap-cell level-${c.level} ${c.future ? 'future' : ''}`}
                title={`${c.iso}${c.mins ? ` · ${c.mins} 分钟` : ''}`}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}

function TopRecipes({ plans }) {
  // 统计每道菜被做过多少次，取前5个
  const recipeCounts = {};
  for (const p of plans) {
    if (!p.cooked || !p.recipe) continue;
    const key = p.recipeId;
    recipeCounts[key] = (recipeCounts[key] || 0) + 1;
  }

  const sorted = Object.entries(recipeCounts)
    .map(([recipeId, count]) => {
      const p = plans.find(pl => pl.recipeId === recipeId && pl.recipe);
      return { recipeId, count, recipe: p?.recipe };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  if (sorted.length === 0) return null;

  return (
    <div className="top-recipes">
      <h3 className="subhead">常做的菜</h3>
      <div className="top-list">
        {sorted.map((item, idx) => (
          <div key={item.recipeId} className="top-item">
            <span className="top-rank">{idx + 1}</span>
            <span className="name">{item.recipe?.title || '(食谱已删除)'}</span>
            <span className="times">{item.count} 次</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function RangeAddBar({ plans, today, onAdd }) {
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() + 6);
    return isoFor(d);
  });
  const [done, setDone] = useState(false);

  const inRange = plans.filter(p => p.date >= from && p.date <= to);
  const ids = Array.from(new Set(inRange.map(p => p.recipeId)));

  const apply = () => {
    if (ids.length === 0) return;
    onAdd(ids);
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };

  const setQuick = (days) => {
    const d = new Date(); d.setDate(d.getDate() + days - 1);
    setFrom(today);
    setTo(isoFor(d));
  };

  return (
    <div className="range-bar">
      <input type="date" className="input" aria-label="开始日期" value={from} onChange={e => setFrom(e.target.value)} />
      <span className="sep">到</span>
      <input type="date" className="input" aria-label="结束日期" value={to} onChange={e => setTo(e.target.value)} />
      <button className="btn ghost small" onClick={() => setQuick(3)}>3 天</button>
      <button className="btn ghost small" onClick={() => setQuick(7)}>7 天</button>
      <button className="btn primary small push" onClick={apply} disabled={ids.length === 0}>
        {done ? '已加入菜单' : `${ids.length} 道菜加入菜单`}
      </button>
    </div>
  );
}

function PlanView({ cart, mode, session, folders }) {
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showPicker, setShowPicker] = useState(null);
  const [showShare, setShowShare] = useState(false);
  const [userMap, setUserMap] = useState({});
  const [pendingMealType, setPendingMealType] = useState(null);
  const [openRecipe, setOpenRecipe] = useState(null);
  const openRecipeById = async (id) => {
    if (!id) return;
    const res = await authFetch(`/api/recipes/${id}`);
    const data = await res.json();
    if (data.recipe) setOpenRecipe(data.recipe);
  };
  const today = todayISO();
  const initialDate = today;
  const [selectedDate, setSelectedDate] = useState(initialDate);
  const [viewYear, setViewYear] = useState(() => new Date().getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date().getMonth());

  const load = async () => {
    setLoading(true);
    try {
      // Pull a generous window: previous month, this month, next month — covers grid + neighbours.
      const start = new Date(viewYear, viewMonth - 1, 1);
      const end = new Date(viewYear, viewMonth + 2, 0);
      const url = `/api/plans?from=${isoFor(start)}&to=${isoFor(end)}`;
      const res = await authFetch(url);
      const data = await res.json();
      setPlans(data.plans || []);
      // Collect owner IDs and fetch their profiles
      const ownerIds = Array.from(new Set((data.plans || []).map(p => p.ownerId).filter(Boolean)));
      if (ownerIds.length > 0) {
        const res = await authFetch('/api/users/lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: ownerIds }),
        });
        const data = await res.json();
        setUserMap(data.users || {});
      }
    } finally { setLoading(false); }
  };

  useEffect(() => { load(); }, [mode, viewYear, viewMonth]);

  const remove = async (planId) => {
    await authFetch(`/api/plans/${planId}`, { method: 'DELETE' });
    load();
  };
  const toggleCooked = async (plan) => {
    await authFetch(`/api/plans/${plan.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cooked: !plan.cooked }),
    });
    load();
  };
  const addAllToCart = (recipeIds) => {
    for (const id of recipeIds) if (!cart.has(id)) cart.toggle(id);
  };

  // History mode shows only cooked entries; plan mode shows everything.
  const visiblePlans = mode === 'history' ? plans.filter(p => p.cooked) : plans;
  const byDate = new Map();
  for (const p of visiblePlans) {
    if (!byDate.has(p.date)) byDate.set(p.date, []);
    byDate.get(p.date).push(p);
  }

  const grid = buildMonthGrid(viewYear, viewMonth);

  const goPrev = () => {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1); }
    else setViewMonth(m => m - 1);
  };
  const goNext = () => {
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1); }
    else setViewMonth(m => m + 1);
  };
  const goToday = () => {
    const n = new Date();
    setViewYear(n.getFullYear());
    setViewMonth(n.getMonth());
    setSelectedDate(today);
  };

  const selectedList = byDate.get(selectedDate) || [];
  const isToday = selectedDate === today;
  const isFuture = selectedDate >= today;
  const allowEdit = mode === 'plan' ? isFuture : true; // history can still toggle/remove

  return (
    <div>
      <div className="section-head">
        <h2>{mode === 'history' ? '做菜记录' : '做菜计划'}</h2>
      </div>

      {mode === 'history' && (
        <>
          <HeatMap plans={plans.filter(p => !p.ownerId || p.ownerId === session?.user?.id)} />
          <TopRecipes plans={plans.filter(p => !p.ownerId || p.ownerId === session?.user?.id)} />
        </>
      )}
      {mode === 'plan' && (
        <RangeAddBar
          plans={plans}
          today={today}
          onAdd={(ids) => addAllToCart(ids)}
        />
      )}

      <div className="cal">
        <div className="cal-head">
          <button className="btn ghost small" onClick={goPrev} aria-label="上个月">‹</button>
          <div className="cal-title">{viewYear} 年 {viewMonth + 1} 月</div>
          <button className="btn ghost small" onClick={goNext} aria-label="下个月">›</button>
          <button className="btn ghost small" onClick={goToday}>今天</button>
        </div>
        <div className="cal-weekdays">
          {['日','一','二','三','四','五','六'].map((w) => <div key={w}>{w}</div>)}
        </div>
        <div className="cal-grid">
          {grid.map(({ iso, inMonth }) => {
            const has = byDate.has(iso);
            const list = byDate.get(iso) || [];
            const allCooked = list.length > 0 && list.every(p => p.cooked);
            return (
              <button
                key={iso}
                className={[
                  'cal-cell',
                  inMonth ? '' : 'out',
                  iso === today ? 'today' : '',
                  iso === selectedDate ? 'selected' : '',
                  has ? 'has' : '',
                  allCooked ? 'all-cooked' : '',
                ].join(' ')}
                onClick={() => setSelectedDate(iso)}
              >
                <span className="cal-num">{new Date(iso + 'T00:00:00').getDate()}</span>
                {has && <span className="cal-dot" />}
              </button>
            );
          })}
        </div>
      </div>

      <div className={`plan-day ${isToday ? 'today' : ''}`}>
        <div className="plan-day-head">
          <div>
            <div className="plan-big-date">{monthDayLabel(selectedDate)}</div>
            <div className="plan-weekday">
              <span>{weekdayLong(selectedDate)}</span>
              <span>{relativeLabel(selectedDate)}</span>
            </div>
          </div>
          {mode === 'plan' && (
            <div className="btns">
              {selectedList.length > 0 && (
                <button className="btn ghost small"
                  onClick={() => addAllToCart(selectedList.filter(p => !p.cooked).map(p => p.recipeId))}>全部加入菜单</button>
              )}
              <button className="btn ghost small" onClick={() => setShowShare(true)}>共享计划</button>
            </div>
          )}
        </div>

        {loading
          ? <p className="empty inline">加载中…</p>
          : (mode === 'history' && selectedList.length === 0)
            ? <p className="empty inline">这一天没有记录</p>
            : (() => {
              const MEALS = [
                { key: 'breakfast', label: '早餐' },
                { key: 'lunch', label: '午餐' },
                { key: 'dinner', label: '晚餐' },
                { key: 'snack', label: '加餐' },
              ];
              return (
                <div>
                  {MEALS.map(meal => {
                    const mealPlans = selectedList.filter(p => (p.mealType || 'dinner') === meal.key);
                    if (mode !== 'plan' && mealPlans.length === 0) return null;
                    return (
                      <div key={meal.key} className="meal">
                        <div className="meal-head">
                          <span>{meal.label}</span>
                          {mode === 'plan' && (
                            <button className="btn ghost tiny"
                              onClick={() => { setPendingMealType(meal.key); setShowPicker(selectedDate); }}>+ 加菜</button>
                          )}
                        </div>
                        <div className="plan-cards">
                          {mealPlans.map((p) => {
                            const owner = p.ownerId && userMap[p.ownerId];
                            const ownerName = owner?.name || owner?.email || null;
                            return (
                              <div key={p.id} className={`plan-card ${mode === 'plan' && p.cooked ? 'cooked' : ''}`}>
                                {mode === 'plan' && (
                                  <button className="plan-cooked-toggle" onClick={() => toggleCooked(p)}
                                    aria-label={p.cooked ? '标为未做' : '标为做过'} aria-pressed={!!p.cooked}>✓</button>
                                )}
                                {p.recipe?.coverImage && (
                                  <img className="plate lg" src={cdnImg(p.recipe.coverImage)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
                                    onError={(e) => fallbackViaProxy(e, p.recipe.coverImage)}
                                    style={{ cursor: p.recipeId ? 'pointer' : 'default' }}
                                    onClick={() => openRecipeById(p.recipeId)} />
                                )}
                                <div className="plan-card-body" style={{ cursor: p.recipeId ? 'pointer' : 'default' }}
                                  onClick={() => openRecipeById(p.recipeId)}>
                                  <div className="plan-card-title">{p.recipe?.title || '(食谱已删除)'}</div>
                                  {ownerName && <div className="plan-card-label">{ownerName} 加入</div>}
                                  {p.recipe?.cookTime && <div className="plan-card-meta">烹饪 {p.recipe.cookTime}</div>}
                                </div>
                                {mode === 'plan' && (
                                  <button className="btn danger tiny" onClick={() => remove(p.id)}>移除</button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()
        }
      </div>

      {showPicker && (
        <RecipePickerModal
          date={showPicker}
          onClose={() => { setShowPicker(null); setPendingMealType(null); }}
          onConfirm={async (recipeIds) => {
            for (const recipeId of recipeIds) {
              await authFetch('/api/plans', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ recipeId, date: showPicker, mealType: pendingMealType || 'dinner' }),
              });
            }
            setShowPicker(null);
            setPendingMealType(null);
            load();
          }}
        />
      )}
      {showShare && (
        <PlanShareModal
          initialDate={selectedDate}
          onClose={() => setShowShare(false)}
          onMemberRemoved={load}
        />
      )}
      {openRecipe && (
        <RecipeDetail
          recipe={openRecipe}
          folders={folders || []}
          onClose={() => setOpenRecipe(null)}
        />
      )}
    </div>
  );
}

function RecipePickerModal({ date, onClose, onConfirm }) {
  useBodyScrollLock();
  const [recipes, setRecipes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState(new Set());

  useEffect(() => {
    sbListRecipes().then(recipes => { setRecipes(recipes); setLoading(false); });
  }, []);

  const filtered = recipes.filter(r => !q || (r.title || '').toLowerCase().includes(q.toLowerCase()));

  const toggle = (recipeId) => {
    const newSet = new Set(selected);
    if (newSet.has(recipeId)) newSet.delete(recipeId);
    else newSet.add(recipeId);
    setSelected(newSet);
  };

  const handleConfirm = async () => {
    if (selected.size === 0) return;
    await onConfirm(Array.from(selected));
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" style={{ maxWidth: 520 }} onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          <h2>添加菜到 {formatDateLabel(date)}</h2>
        </div>
        <div className="sheet-body" style={{ gap: 12 }}>
          <input className="input" placeholder="搜索食谱" aria-label="搜索食谱" value={q} onChange={e => setQ(e.target.value)} />
          {loading ? <p className="empty">加载中…</p> : (
            <div className="ing-list">
              {filtered.map(r => (
                <div
                  key={r.id}
                  className={`ing pickable ${selected.has(r.id) ? 'picked' : ''}`}
                  onClick={() => toggle(r.id)}
                >
                  <div className="lead">
                    {r.coverImage
                      ? <img className="plate sm" src={cdnImg(r.coverImage)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => fallbackViaProxy(e, r.coverImage)} />
                      : <span className="plate sm" />}
                    <span className="name">{r.title || '未命名'}</span>
                  </div>
                  <span className={`check ${selected.has(r.id) ? 'on' : ''}`}>{selected.has(r.id) ? '✓' : ''}</span>
                </div>
              ))}
              {filtered.length === 0 && <p className="empty">没有匹配的食谱</p>}
            </div>
          )}
          {selected.size > 0 && (
            <div className="sheet-foot">
              <button className="btn primary" onClick={handleConfirm}>添加 {selected.size} 道菜</button>
              <button className="btn ghost" onClick={onClose}>取消</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PlanShareModal({ initialDate, onClose, onMemberRemoved }) {
  useBodyScrollLock();
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [invite, setInvite] = useState(null);
  const [inviteRole, setInviteRole] = useState('editor');
  const [copied, setCopied] = useState(false);
  const [dateMode, setDateMode] = useState('range');
  const [dateFrom, setDateFrom] = useState(initialDate || todayISO());
  const [dateTo, setDateTo] = useState(initialDate || todayISO());
  const [pickedDates, setPickedDates] = useState(new Set([initialDate || todayISO()]));

  useEffect(() => {
    const load = async () => {
      try {
        const res = await authFetch('/api/plans/members');
        const data = await res.json();
        setMembers(data.members || []);
      } finally { setLoading(false); }
    };
    load();
  }, []);

  const getSelectedDates = () => {
    if (dateMode === 'range') {
      const dates = [];
      const from = new Date(dateFrom);
      const to = new Date(dateTo);
      for (let d = new Date(from); d <= to; d.setDate(d.getDate() + 1)) {
        dates.push(isoFor(d));
      }
      return dates;
    } else {
      return Array.from(pickedDates).sort();
    }
  };

  const createInvite = async () => {
    const dates = getSelectedDates();
    if (dates.length === 0) { alert('请选择至少一天'); return; }
    setGenerating(true);
    try {
      const res = await authFetch('/api/plans/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: inviteRole, ttlDays: 7, dates }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setInvite(data.invite);
    } catch (e) {
      alert('生成失败: ' + e.message);
    } finally { setGenerating(false); }
  };

  const copyLink = () => {
    const link = `${window.location.origin}/plan-invite/${invite.token}`;
    navigator.clipboard.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const removeMember = async (userId) => {
    if (!confirm('确定要移除此成员吗？')) return;
    try {
      await authFetch(`/api/plans/members/${userId}`, { method: 'DELETE' });
      setMembers(members.filter(m => m.userId !== userId));
      onMemberRemoved();
    } catch (e) {
      alert('移除失败: ' + e.message);
    }
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" style={{ maxWidth: 520 }} onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          <h2>共享我的做菜计划</h2>
        </div>
        <div className="sheet-body" style={{ gap: 24 }}>
          {loading ? (
            <p className="empty">加载中…</p>
          ) : (
            <>
              {members.length > 0 && (
                <div>
                  <h3 className="subhead">成员</h3>
                  <div className="ing-list">
                    {members.map(m => (
                      <div key={m.userId} className="ing">
                        <div>
                          <span className="name">{m.name || m.email}</span>
                          <span className="notes">
                            {m.role === 'editor' ? '可编辑' : '只读'}，{new Date(m.joinedAt).toLocaleDateString('zh-CN')} 加入
                          </span>
                        </div>
                        <button className="btn danger tiny" onClick={() => removeMember(m.userId)}>移除</button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <h3 className="subhead">共享哪几天</h3>
                <div className="row" style={{ marginBottom: 10 }}>
                  <button className={`btn small grow ${dateMode === 'range' ? 'on' : 'ghost'}`} onClick={() => setDateMode('range')}>连续几天</button>
                  <button className={`btn small grow ${dateMode === 'pick' ? 'on' : 'ghost'}`} onClick={() => setDateMode('pick')}>挑选日期</button>
                </div>
                {dateMode === 'range' ? (
                  <div className="row">
                    <input type="date" className="input grow" aria-label="开始日期" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
                    <span className="muted">到</span>
                    <input type="date" className="input grow" aria-label="结束日期" value={dateTo} onChange={e => setDateTo(e.target.value)} />
                  </div>
                ) : (
                  <>
                    <div className="row" style={{ marginBottom: 10 }}>
                      <input
                        type="date"
                        className="input grow"
                        aria-label="添加日期"
                        onChange={e => {
                          if (e.target.value) {
                            const s = new Set(pickedDates);
                            s.add(e.target.value);
                            setPickedDates(s);
                            e.target.value = '';
                          }
                        }}
                      />
                      <button className="btn ghost small" onClick={() => setPickedDates(new Set([initialDate || todayISO()]))}>清除</button>
                    </div>
                    <div className="chips">
                      {Array.from(pickedDates).sort().map(d => (
                        <button
                          key={d}
                          className="chip"
                          aria-label={`移除 ${monthDayLabel(d)}`}
                          onClick={() => { const s = new Set(pickedDates); s.delete(d); setPickedDates(s); }}
                        >
                          {monthDayLabel(d)} ✕
                        </button>
                      ))}
                    </div>
                  </>
                )}
                <p className="muted" style={{ marginTop: 10 }}>
                  共 {dateMode === 'range' ? getSelectedDates().length : pickedDates.size} 天
                </p>
              </div>

              <div>
                <h3 className="subhead">邀请链接</h3>
                {!invite ? (
                  <div className="row">
                    <select className="input grow" aria-label="权限" value={inviteRole} onChange={e => setInviteRole(e.target.value)}>
                      <option value="editor">可编辑</option>
                      <option value="viewer">只读</option>
                    </select>
                    <button className="btn primary" onClick={createInvite} disabled={generating}>
                      {generating ? '生成中…' : '生成链接'}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="row">
                      <input
                        className="input grow"
                        aria-label="邀请链接"
                        value={`${window.location.origin}/plan-invite/${invite.token}`}
                        readOnly
                        onFocus={e => e.target.select()}
                        style={{ fontSize: 13 }}
                      />
                      <button className="btn primary" onClick={copyLink}>{copied ? '已复制' : '复制'}</button>
                    </div>
                    <p className="muted" style={{ marginTop: 8 }}>7 天内有效</p>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function FolderBar({ folders, setFolders, active, setActive, reload, userId }) {
  const [shareFor, setShareFor] = useState(null);

  const create = async () => {
    const name = prompt('文件夹名称');
    if (!name?.trim()) return;
    const folder = await sbCreateFolder(name.trim(), userId);
    await reload();
    setActive(folder.id);
  };

  const rename = async (f, e) => {
    e.stopPropagation();
    const name = prompt('改名为', f.name);
    if (!name?.trim() || name.trim() === f.name) return;
    await sbRenameFolder(f.id, name.trim());
    reload();
  };

  const remove = async (f, e) => {
    e.stopPropagation();
    if (folders.length <= 1) return alert('至少保留一个文件夹');
    if (!confirm(`删除文件夹「${f.name}」？里面的食谱会变成「无文件夹」。`)) return;
    await sbDeleteFolder(f.id);
    if (active === f.id) setActive(folders.find(x => x.id !== f.id)?.id || null);
    reload();
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
  );

  const onDragEnd = async (event) => {
    const { active: a, over } = event;
    if (!over || a.id === over.id) return;
    const oldIdx = folders.findIndex(f => f.id === a.id);
    const newIdx = folders.findIndex(f => f.id === over.id);
    if (oldIdx < 0 || newIdx < 0) return;
    const reordered = arrayMove(folders, oldIdx, newIdx);
    setFolders?.(reordered);
    try {
      await sbReorderFolders(userId, reordered.map(f => f.id));
    } catch (e) {
      reload();
    }
  };

  return (
    <>
      <div className="folder-bar">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={folders.map(f => f.id)} strategy={horizontalListSortingStrategy}>
            {folders.map(f => (
              <SortableFolderPill
                key={f.id}
                folder={f}
                active={active === f.id}
                onSelect={setActive}
                onShare={(folder) => setShareFor(folder)}
                onRename={rename}
                onRemove={remove}
              />
            ))}
          </SortableContext>
        </DndContext>
        <button className="folder-pill add" onClick={create}>+ 新建</button>
      </div>
      {shareFor && <ShareModal folder={shareFor} onClose={() => setShareFor(null)} />}
    </>
  );
}

function ShareModal({ folder, onClose }) {
  useBodyScrollLock();
  const [role, setRole] = useState('editor');
  const [ttl, setTtl] = useState(7);
  const [link, setLink] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [members, setMembers] = useState(null);

  const loadMembers = async () => {
    const res = await authFetch(`/api/folders/${folder.id}/members`);
    if (res.ok) setMembers(await res.json());
  };

  useEffect(() => { loadMembers(); }, [folder.id]);

  const removeMember = async (userId) => {
    if (!confirm('确认移除该成员?')) return;
    await authFetch(`/api/folders/${folder.id}/members/${userId}`, { method: 'DELETE' });
    loadMembers();
  };

  const generate = async () => {
    setLoading(true);
    try {
      const res = await authFetch(`/api/folders/${folder.id}/invite`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, ttlDays: ttl }),
      });
      const data = await res.json();
      if (data.invite) setLink(`${window.location.origin}/invite/${data.invite.token}`);
    } finally { setLoading(false); }
  };

  const copy = async () => {
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch {}
  };

  const displayName = (u) => u?.name || u?.email || u?.userId?.slice(0, 8);

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" style={{ maxWidth: 480 }} onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          <h2>分享「{folder.name}」</h2>
        </div>
        <div className="sheet-body">
          {members && (
            <div className="block">
              <h3>成员 ({1 + members.members.length})</h3>
              <div className="ing-list">
                <div className="ing">
                  <div>
                    <span className="name">{displayName(members.owner)}</span>
                    <span className="notes">拥有者</span>
                  </div>
                </div>
                {members.members.map((m) => (
                  <div key={m.userId} className="ing">
                    <div>
                      <span className="name">{displayName(m)}</span>
                      <span className="notes">{m.role === 'editor' ? '可编辑' : '只读'}</span>
                    </div>
                    <button className="btn danger tiny" onClick={() => removeMember(m.userId)}>移除</button>
                  </div>
                ))}
                {members.members.length === 0 && (
                  <p className="empty inline">还没有其他成员</p>
                )}
              </div>
            </div>
          )}

          <div className="field">
            <label>权限</label>
            <select className="input" value={role} onChange={e => setRole(e.target.value)}>
              <option value="editor">可编辑(增删食谱)</option>
              <option value="viewer">只读</option>
            </select>
          </div>
          <div className="field">
            <label>有效期</label>
            <select className="input" value={ttl} onChange={e => setTtl(+e.target.value)}>
              <option value={1}>1 天</option>
              <option value={7}>7 天</option>
              <option value={30}>30 天</option>
              <option value={0}>永久</option>
            </select>
          </div>
          {!link
            ? <button className="btn primary" onClick={generate} disabled={loading}>
                {loading ? '生成中…' : '生成邀请链接'}
              </button>
            : <>
                <div className="field">
                  <label>邀请链接</label>
                  <input className="input" readOnly value={link} onFocus={e => e.target.select()} />
                </div>
                <button className="btn primary" onClick={copy}>
                  {copied ? '已复制' : '复制链接'}
                </button>
              </>
          }
        </div>
      </div>
    </div>
  );
}

const MAX_SHOTS = 9;
const SHOT_MAX_EDGE = 2000;
// 后端请求体上限 10MB，这里给 JSON 结构留点余量
const SHOTS_BASE64_BUDGET = 9.5 * 1024 * 1024;
// 识别模型对单张图片也有大小限制
const SHOT_BASE64_MAX = 4.5 * 1024 * 1024;

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const src = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(src); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(src); reject(new Error('无法读取')); };
    img.src = src;
  });
}

// 压成 JPEG，返回不含 data: 前缀的 base64。超出单张额度时先降质量，再缩尺寸。
async function compressShot(file, maxLength) {
  const img = await loadImage(file);
  const canvas = document.createElement('canvas');
  let scale = Math.min(1, SHOT_MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
  let quality = 0.85;
  try {
    for (;;) {
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // 透明 PNG 转 JPEG 时底色会变黑
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
      if (!data) throw new Error('无法读取');
      if (data.length <= maxLength) return data;
      if (quality > 0.7) quality -= 0.1;
      else scale *= 0.85;
    }
  } finally {
    canvas.width = 0; // iOS 的 canvas 内存有限，用完立即释放
    canvas.height = 0;
  }
}

function ShortcutModal({ onClose }) {
  useBodyScrollLock();
  // 令牌只放在组件状态里，不写 localStorage
  const [token, setToken] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState('');
  const endpoint = new URL(apiUrl('/api/shortcut/save'), window.location.origin).href;

  const request = async (options, fallback) => {
    try {
      const res = await authFetch('/api/shortcut/token', options);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || fallback);
      return data;
    } catch (e) {
      // 网络错误和非 JSON 响应的原始报错是英文，换成可读文案
      throw e instanceof TypeError || e instanceof SyntaxError ? new Error(fallback) : e;
    }
  };

  useEffect(() => {
    request(undefined, '读取令牌失败')
      .then((d) => setToken(d.token))
      // 读取失败时不显示“生成令牌”，避免无确认地覆盖已有令牌
      .catch((e) => { setError(e.message); setLoadFailed(true); })
      .finally(() => setLoading(false));
  }, []);

  const generate = async () => {
    if (token && !confirm('重置后，旧快捷指令会失效。确定重置？')) return;
    setBusy(true); setError(''); setCopied('');
    try {
      const data = await request({ method: 'POST' }, token ? '重置令牌失败' : '生成令牌失败');
      setToken(data.token);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const copy = async (key, value) => {
    setError('');
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      if (key === 'token') setVisible(true); // 打码状态下没法手动选中复制
      setError('复制失败，请手动选择复制');
    }
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" style={{ maxWidth: 480 }} onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose} aria-label="关闭">✕</button>
          <h2>iPhone 快捷指令</h2>
        </div>
        <div className="sheet-body" style={{ gap: 20 }}>
          <div className="field">
            <label htmlFor="shortcut-url">接口地址</label>
            <div className="row">
              <input id="shortcut-url" className="input grow" readOnly value={endpoint} onFocus={e => e.target.select()} />
              <button className="btn" onClick={() => copy('url', endpoint)}>{copied === 'url' ? '已复制' : '复制'}</button>
            </div>
          </div>

          {loading ? <p className="empty inline">加载中…</p> : loadFailed ? null : token ? (
            <>
              <div className="field">
                <label htmlFor="shortcut-token">令牌</label>
                <input id="shortcut-token" className="input" readOnly
                  value={visible ? token : '•'.repeat(24)} onFocus={e => e.target.select()} />
              </div>
              <div className="row">
                <button className="btn primary" onClick={() => copy('token', token)} disabled={busy}>
                  {copied === 'token' ? '已复制' : '复制令牌'}
                </button>
                <button className="btn ghost" onClick={() => setVisible(!visible)}>{visible ? '隐藏' : '显示'}</button>
                <button className="btn danger" onClick={generate} disabled={busy}>{busy ? '重置中…' : '重置'}</button>
              </div>
            </>
          ) : (
            <button className="btn primary" onClick={generate} disabled={busy}>
              {busy ? '生成中…' : '生成令牌'}
            </button>
          )}

          {error && <div className="banner error" role="alert" style={{ margin: 0 }}>{error}</div>}
        </div>
      </div>
    </div>
  );
}

function Extract({ folders, activeFolder, onExtracted }) {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [clipHint, setClipHint] = useState('');
  const [destFolder, setDestFolder] = useState(activeFolder);
  const [shots, setShots] = useState([]);
  const [showShortcut, setShowShortcut] = useState(false);
  const shotsRef = useRef(shots);
  const fileRef = useRef(null);
  shotsRef.current = shots;

  useEffect(() => { if (activeFolder) setDestFolder(activeFolder); }, [activeFolder]);
  useEffect(() => () => shotsRef.current.forEach((s) => URL.revokeObjectURL(s.preview)), []);

  const submit = async (raw) => {
    const target = extractXhsUrl(raw) || (raw || '').trim();
    if (!target || loading) return;
    setLoading('link'); setError(null); setStatus(null); setClipHint('');
    try {
      const res = await authFetch('/api/recipe/from-link', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target, folderId: destFolder }),
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); }
      catch {
        throw new Error(`服务器返回异常 (HTTP ${res.status})。请稍后重试。${text.slice(0, 120)}`);
      }
      if (!res.ok) throw new Error(data.error || '抓取失败');
      const n = data.count || 1;
      setStatus(data.duplicate
        ? `这条已经存过了${n > 1 ? `（${n} 道菜）` : ''}，正在打开我的食谱`
        : `已保存${n > 1 ? ` ${n} 道菜` : ''}，正在打开我的食谱`);
      onExtracted?.();
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };

  const addShots = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ''; // 允许删掉后重新选同一张
    if (files.length === 0) return;
    const room = MAX_SHOTS - shots.length;
    const added = files.slice(0, room).map((file) => {
      const preview = URL.createObjectURL(file);
      return { file, preview };
    });
    setShots([...shots, ...added]);
    setStatus(null);
    setError(files.length > room ? `最多上传 ${MAX_SHOTS} 张截图，多出的没有添加` : null);
  };

  const removeShot = (shot) => {
    URL.revokeObjectURL(shot.preview);
    setShots(shots.filter((s) => s !== shot));
    setError(null);
  };

  const submitShots = async () => {
    if (shots.length === 0 || loading) return;
    setLoading('shots'); setError(null); setStatus(null); setClipHint('');
    try {
      const maxLength = Math.min(SHOT_BASE64_MAX, Math.floor(SHOTS_BASE64_BUDGET / shots.length));
      const images = [];
      // 逐张压缩，避免手机上同时解码多张大图
      for (const [i, shot] of shots.entries()) {
        let data;
        try { data = await compressShot(shot.file, maxLength); }
        catch { throw new Error(`第 ${i + 1} 张图片无法读取，请删除后换一张`); }
        images.push({ mediaType: 'image/jpeg', data });
      }
      let res, text;
      try {
        res = await authFetch('/api/recipe/from-screenshots', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images, folderId: destFolder }),
        });
        text = await res.text();
      } catch {
        throw new Error('网络连接失败，请检查网络后重试');
      }
      let body;
      try { body = JSON.parse(text); }
      catch {
        throw new Error(res.status === 413
          ? '图片太大，请减少张数后重试'
          : `服务器返回异常 (HTTP ${res.status})，请稍后重试`);
      }
      if (!res.ok) throw new Error(body?.error || '识别失败，请稍后重试');
      shots.forEach((s) => URL.revokeObjectURL(s.preview));
      setShots([]);
      const n = body.count || 1;
      setStatus(`已保存${n > 1 ? ` ${n} 道菜` : ''}，正在打开我的食谱`);
      onExtracted?.();
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  };

  const pasteAndExtract = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text?.trim()) { setError('剪贴板是空的'); return; }
      const found = extractXhsUrl(text) || text.trim();
      setUrl(found);
      submit(found);
    } catch {
      setError('无法读取剪贴板,请手动粘贴');
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const found = extractXhsUrl(params.get('url') || params.get('text') || params.get('title') || '');
    if (found) {
      setUrl(found);
      submit(found);
      window.history.replaceState({}, '', '/');
      return;
    }
    // best-effort 自动检查剪贴板（多数浏览器需要用户手势,失败就降级到提示按钮）
    (async () => {
      try {
        const text = await navigator.clipboard.readText();
        const f = extractXhsUrl(text);
        if (f) setClipHint(f);
      } catch { /* 没权限就算了 */ }
    })();
  }, []);

  return (
    <div>
      {clipHint && !url && (
        <button className="banner hint" onClick={() => { setUrl(clipHint); submit(clipHint); }}>
          剪贴板里有一条小红书链接，点这里提取
        </button>
      )}

      <div className="field" style={{ marginBottom: 12 }}>
        <input
          className="input"
          aria-label="小红书链接或分享文字"
          value={url}
          onChange={e => setUrl(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && submit(url)}
          placeholder="粘贴小红书链接或整段分享文字"
        />
      </div>

      {folders.length > 0 && (
        <div className="field-inline" style={{ marginBottom: 16 }}>
          <label htmlFor="dest-folder">保存到</label>
          <select id="dest-folder" className="input" value={destFolder || ''} onChange={e => setDestFolder(e.target.value)}>
            {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </div>
      )}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={() => submit(url)} disabled={!url.trim() || !!loading}>
          {loading === 'link' ? '提取中…' : '提取食谱'}
        </button>
        <button className="btn ghost" onClick={pasteAndExtract} disabled={!!loading}>
          从剪贴板粘贴
        </button>
        <button className="btn ghost" onClick={() => fileRef.current?.click()} disabled={!!loading}>
          上传截图
        </button>
        <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={addShots} />
      </div>

      {shots.length > 0 && (
        <div className="shots">
          <ul className="shots-grid">
            {shots.map((shot, i) => (
              <li key={shot.preview} className="shot">
                <img src={shot.preview} alt={`截图 ${i + 1}`} />
                <button type="button" className="shot-remove" aria-label={`删除截图 ${i + 1}`}
                  onClick={() => removeShot(shot)} disabled={!!loading}>✕</button>
              </li>
            ))}
          </ul>
          <button className="btn primary" onClick={submitShots} disabled={!!loading}>
            {loading === 'shots' ? '识别中…' : `识别 ${shots.length} 张截图`}
          </button>
        </div>
      )}

      {error && <div className="banner error">{error}</div>}
      {status && !error && <div className="banner success">{status}</div>}

      <div style={{ marginTop: 32 }}>
        <button className="btn ghost tiny" onClick={() => setShowShortcut(true)}>iPhone 快捷指令</button>
      </div>
      {showShortcut && <ShortcutModal onClose={() => setShowShortcut(false)} />}
    </div>
  );
}

function Library({ recipes, loading, reload, folders, activeFolder, session, cart }) {
  const [selected, setSelected] = useState(null);
  const [selectedBatch, setSelectedBatch] = useState(new Set());
  const [batchMode, setBatchMode] = useState(false);
  const [q, setQ] = useState('');
  const [userMap, setUserMap] = useState({});

  const currentFolder = (folders || []).find((f) => f.id === activeFolder);
  const isShared = currentFolder && (!currentFolder.isOwner || currentFolder.memberCount > 0);

  useEffect(() => {
    if (!isShared) return;
    const ids = Array.from(new Set(recipes.map((r) => r.userId).filter(Boolean)));
    const missing = ids.filter((id) => !userMap[id]);
    if (missing.length === 0) return;
    authFetch('/api/users/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: missing }),
    })
      .then((r) => r.json())
      .then((d) => setUserMap((prev) => ({ ...prev, ...(d.users || {}) })));
  }, [recipes, isShared]);

  const labelFor = (userId) => {
    if (!userId || userId === session?.user?.id) return null;
    const u = userMap[userId];
    return u?.name || u?.email?.split('@')[0] || null;
  };

  const moveTo = async (recipeId, folderId) => {
    await sbMoveRecipe(recipeId, folderId);
    setSelected(null);
    reload();
  };

  const bulkMoveTo = async (folderId) => {
    if (selectedBatch.size === 0) return;
    await sbBatchMoveRecipes(Array.from(selectedBatch), folderId);
    setSelectedBatch(new Set());
    reload();
  };

  const bulkDelete = async () => {
    if (selectedBatch.size === 0) return;
    if (!confirm(`确定删除选中的 ${selectedBatch.size} 道食谱？`)) return;
    await sbBatchDeleteRecipes(Array.from(selectedBatch));
    setSelectedBatch(new Set());
    setBatchMode(false);
    reload();
  };

  const filtered = recipes.filter(r => {
    const term = q.toLowerCase();
    return !term
      || (r.title || '').toLowerCase().includes(term)
      || (r.tags || []).some(t => (t || '').toLowerCase().includes(term));
  });

  const open = async (id) => {
    const recipe = await sbGetRecipe(id);
    setSelected(recipe);
  };

  const remove = async (id) => {
    if (!confirm('确定删除这条食谱？')) return;
    await sbDeleteRecipe(id);
    if (selected?.id === id) setSelected(null);
    reload();
  };

  if (loading) return <p className="empty">加载中…</p>;

  return (
    <div>
      <div className="search">
        <input
          className="input"
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder="搜索食谱或标签"
          aria-label="搜索食谱或标签"
        />
        {filtered.length > 0 && (
          <button
            className={`btn ${batchMode ? 'on' : 'ghost'}`}
            onClick={() => {
              setBatchMode(!batchMode);
              if (batchMode) setSelectedBatch(new Set());
            }}
          >
            {batchMode ? '完成' : '多选'}
          </button>
        )}
      </div>
      {batchMode && (
        <div className="batch-bar">
          <div>
            <span style={{ whiteSpace: 'nowrap' }}>已选 {selectedBatch.size} 道</span>
            <button
              className="btn ghost tiny"
              onClick={() => {
                if (selectedBatch.size === filtered.length && selectedBatch.size > 0) {
                  setSelectedBatch(new Set());
                } else {
                  setSelectedBatch(new Set(filtered.map(r => r.id)));
                }
              }}
            >
              {selectedBatch.size === filtered.length && selectedBatch.size > 0 ? '取消全选' : '全选'}
            </button>
          </div>
          <div>
            {selectedBatch.size > 0 && (
              <select
                className="input"
                aria-label="移到文件夹"
                style={{ width: 'auto', padding: '6px 10px', fontSize: 13 }}
                value=""
                onChange={(e) => {
                  if (e.target.value) {
                    bulkMoveTo(e.target.value);
                    e.target.value = '';
                  }
                }}
              >
                <option value="">移到...</option>
                {folders.filter(f => f.id !== activeFolder).map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            )}
            {selectedBatch.size > 0 && (
              <button className="btn danger small" onClick={bulkDelete}>删除</button>
            )}
          </div>
        </div>
      )}
      <p className="lib-meta">{filtered.length} 道食谱</p>

      {filtered.length === 0 ? (
        <div className="empty">
          <h3>{q ? '没有匹配的食谱' : '这里还没有食谱'}</h3>
          <p>{q ? '换个关键词试试' : '在「提取」里粘贴一条小红书链接'}</p>
        </div>
      ) : (
        <div className="cards">
          {filtered.map(r => (
            <div
              key={r.id}
              className={`card ${selectedBatch.has(r.id) ? 'selected' : ''}`}
              onClick={() => {
                if (batchMode) {
                  const newSet = new Set(selectedBatch);
                  if (newSet.has(r.id)) newSet.delete(r.id);
                  else newSet.add(r.id);
                  setSelectedBatch(newSet);
                } else {
                  open(r.id);
                }
              }}
            >
              {batchMode && (
                <input
                  type="checkbox"
                  checked={selectedBatch.has(r.id)}
                  onChange={(e) => {
                    e.stopPropagation();
                    const newSet = new Set(selectedBatch);
                    if (newSet.has(r.id)) newSet.delete(r.id);
                    else newSet.add(r.id);
                    setSelectedBatch(newSet);
                  }}
                  className="card-check"
                  aria-label={`选择 ${r.title || '未命名'}`}
                  onClick={(e) => e.stopPropagation()}
                />
              )}
              {r.coverImage
                ? <img className="card-img" src={cdnImg(r.coverImage)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => fallbackViaProxy(e, r.coverImage)} />
                : <div className="card-img placeholder" />}
              {cart && !batchMode && (
                <button
                  className={`card-cart ${cart.has(r.id) ? 'in' : ''}`}
                  onClick={(e) => { e.stopPropagation(); cart.toggle(r.id); }}
                >
                  {cart.has(r.id) ? '已在菜单' : '+ 菜单'}
                </button>
              )}
              <div className="card-body">
                <div className="card-title">{r.title || '未命名'}</div>
                {r.description && <div className="card-desc">{r.description}</div>}
                <div className="card-meta">
                  {r.cookTime && <span>烹饪 {r.cookTime}</span>}
                  {r.servings && <span>{r.servings}</span>}
                </div>
                {labelFor(r.userId) && (
                  <div className="card-meta">
                    <span>{labelFor(r.userId)} 添加</span>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {selected && (
        <RecipeDetail
          recipe={selected}
          folders={folders}
          addedBy={labelFor(selected.userId)}
          onClose={() => setSelected(null)}
          onDelete={() => remove(selected.id)}
          onMove={(folderId) => moveTo(selected.id, folderId)}
        />
      )}
    </div>
  );
}

function RecipeDetail({ recipe, folders, addedBy, onClose, onDelete, onMove }) {
  useBodyScrollLock();
  const otherFolders = (folders || []).filter(f => f.id !== recipe.folderId);
  const [planDate, setPlanDate] = useState(todayISO());
  const [planAdded, setPlanAdded] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [editTitle, setEditTitle] = useState(recipe.title || '');
  const [saveTitle, setSaveTitle] = useState(false);

  const updateTitle = async () => {
    if (!editTitle.trim()) {
      setEditTitle(recipe.title || '');
      setEditingTitle(false);
      return;
    }
    setSaveTitle(true);
    try {
      await sbUpdateRecipeTitle(recipe.id, editTitle.trim());
      recipe.title = editTitle.trim();
      setEditingTitle(false);
    } catch (e) {
      console.error(e);
      setEditTitle(recipe.title || '');
      setEditingTitle(false);
    } finally {
      setSaveTitle(false);
    }
  };

  const addToPlan = async () => {
    const res = await authFetch('/api/plans', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipeId: recipe.id, date: planDate }),
    });
    const data = await res.json();
    setPlanAdded(true);
    setTimeout(() => setPlanAdded(false), 1500);
  };
  const exportJSON = () => {
    const defaultName = recipe.title || 'recipe';
    const name = prompt('导出文件名', defaultName);
    if (!name) return;
    const blob = new Blob([JSON.stringify(recipe, null, 2)], { type: 'application/json' });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = `${name}.json`; a.click();
    URL.revokeObjectURL(u);
  };

  return (
    <div className="sheet-overlay" onClick={onClose}>
      <div className="sheet" onClick={e => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="sheet-close" onClick={onClose}>✕</button>
          {recipe.coverImage && (
            <img className="sheet-img" src={cdnImg(recipe.coverImage)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => fallbackViaProxy(e, recipe.coverImage)} />
          )}
          {editingTitle ? (
            <div className="row" style={{ marginRight: 40 }}>
              <input
                type="text"
                className="input"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && updateTitle()}
                autoFocus
                style={{ flex: 1 }}
              />
              <button className="btn primary small" onClick={updateTitle} disabled={saveTitle}>{saveTitle ? '保存中…' : '保存'}</button>
              <button className="btn ghost small" onClick={() => { setEditTitle(recipe.title || ''); setEditingTitle(false); }}>取消</button>
            </div>
          ) : (
            <div className="title-row" style={{ marginRight: recipe.coverImage ? 0 : 40 }}>
              <h2>{recipe.title || '未命名'}</h2>
              <button className="btn ghost tiny" onClick={() => setEditingTitle(true)} style={{ marginTop: 4 }}>改名</button>
            </div>
          )}
          {recipe.description && <p className="desc">{recipe.description}</p>}
          {recipe.author && <p className="author">{recipe.author}</p>}
          {addedBy && <p className="author" style={{ marginTop: 4 }}>由 {addedBy} 添加</p>}
        </div>

        <div className="sheet-body">
          {(recipe.servings || recipe.prepTime || recipe.cookTime) && (
            <div className="stats">
              {recipe.servings && <div className="stat"><span className="k">份量</span><span className="v">{recipe.servings}</span></div>}
              {recipe.prepTime && <div className="stat"><span className="k">准备</span><span className="v">{recipe.prepTime}</span></div>}
              {recipe.cookTime && <div className="stat"><span className="k">烹饪</span><span className="v">{recipe.cookTime}</span></div>}
            </div>
          )}

          {recipe.ingredients?.length > 0 && (
            <div className="block">
              <h3>食材</h3>
              <div className="ing-list">
                {recipe.ingredients.map((ing, i) => (
                  <div key={i} className="ing">
                    <div>
                      <span className="name">{ing.name}</span>
                      {ing.notes && <span className="notes">{ing.notes}</span>}
                    </div>
                    {ing.amount && <span className="amount">{ing.amount}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {recipe.steps?.length > 0 && (
            <div className="block">
              <h3>步骤</h3>
              <ol className="steps">
                {recipe.steps.map((s, i) => (
                  <li key={i} className="step">
                    <span className="step-num">{i + 1}</span>
                    <div className="step-text">
                      {s.description}
                      {s.tips && <div className="step-tip">{s.tips}</div>}
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {recipe.tips?.length > 0 && (
            <div className="block">
              <h3>小贴士</h3>
              <div className="tips">
                {recipe.tips.map((t, i) => <div key={i} className="tip">{t}</div>)}
              </div>
            </div>
          )}

          {recipe.tags?.length > 0 && (
            <div className="tags">
              {recipe.tags.map(t => <span key={t} className="tag">{t}</span>)}
            </div>
          )}

          <div className="block">
            <h3>加入计划</h3>
            <div className="row">
              <input
                type="date"
                className="input"
                aria-label="日期"
                value={planDate}
                onChange={(e) => setPlanDate(e.target.value)}
                style={{ width: 'auto', flex: '0 1 200px' }}
              />
              <button className="btn primary" onClick={addToPlan}>
                {planAdded ? '已加入' : '加入这天'}
              </button>
            </div>
          </div>

          <div className="actions">
            {recipe.sourceUrl && <a className="btn ghost" href={recipe.sourceUrl} target="_blank" rel="noreferrer">原帖</a>}
            {recipe.videoUrl && <a className="btn ghost" href={recipe.videoUrl} target="_blank" rel="noreferrer">原视频</a>}
            <button className="btn ghost" onClick={exportJSON}>导出 JSON</button>
            {otherFolders.length > 0 && onMove && (
              <select
                className="input"
                aria-label="移到文件夹"
                value=""
                onChange={(e) => e.target.value && onMove(e.target.value)}
              >
                <option value="">移到...</option>
                {otherFolders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
            )}
            <button className="btn danger" onClick={onDelete}>删除</button>
          </div>
        </div>
      </div>
    </div>
  );
}
