import express from 'express';
import cors from 'cors';
import Anthropic from '@anthropic-ai/sdk';
import crypto from 'crypto';
import 'dotenv/config';
import { fetchXhsPost, XhsFetchError } from './lib/xhs.js';
import { extractVideoFrames } from './lib/video.js';
import { mirrorImage, uploadImage } from './lib/storage.js';
import {
  clientForUser, adminClient,
  insertRecipe, listRecipes, getRecipe, deleteRecipe, findRecipesBySource, updateRecipeTitle, listAllRecipeIdsAndCovers, updateRecipeCover,
  listFolders, createFolder, renameFolder, deleteFolder, reorderFolders, moveRecipe, ensureDefaultFolder,
  createInvite, readInvite, acceptInvite,
  getFolderMembers, removeFolderMember, getUserProfiles,
  listPlans, createPlan, deletePlan, updatePlanCooked,
  createPlanInvite, readPlanInvite, acceptPlanInvite, listPlanMembers, removePlanMember, listSharedOwners,
  getApiToken, saveApiToken, findUserIdByApiToken, getOrCreateOwnFolder,
} from './lib/db.js';

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
// 快捷指令直接弹出 message，所以它的请求体错误也要用同样的格式。
app.use('/api/shortcut/save', (err, _req, res, _next) => {
  const status = err.status || 500;
  res.status(status).json({ success: false, message: status === 413 ? '分享内容太长' : '请求格式错误' });
});
// 请求体解析失败时返回 JSON，而不是 express 默认的 HTML 错误页。
app.use((err, _req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: '上传内容太大，请压缩图片或减少张数' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: '请求格式错误' });
  next(err);
});

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const RECIPE_PROMPT = `你是一位专业的中文菜谱整理师。请仔细分析这个小红书帖子（图片 + 文字），识别其中包含的所有菜品。

**重要**：一个帖子可能包含一道菜或多道菜（合集/食谱集）。请逐一识别每一道独立的菜品。

**忠实原文（最重要）**：只提取图片、视频截图和正文里**真实出现**的信息。视频截图里的字幕/旁白是步骤和调料用量的主要来源，请**逐帧仔细阅读上面的文字**。看不清的用量写「适量」，**绝不要凭经验编造**调料构成、用量或步骤——宁可留空也不要猜。

请严格以 JSON 格式返回（不要 markdown 代码块），结构是一个数组，每个元素是一道菜：
{
  "recipes": [
    {
      "title": "菜品名称",
      "description": "简短描述",
      "servings": "份量",
      "prepTime": "准备时间",
      "cookTime": "烹饪时间",
      "imageIndex": 0,
      "difficulty": 3,
      "effortMinutes": 30,
      "ingredients": [{"name": "食材名", "amount": "用量", "notes": "备注（可选）"}],
      "steps": [{"step": 1, "description": "步骤描述", "tips": "小贴士（可选）"}],
      "tags": ["标签1", "标签2"],
      "tips": ["整体建议1"]
    }
  ]
}

**imageIndex 说明**：图片按顺序输入（从 0 开始），请为每道菜选一张最能代表它的图片，填入它的 index。如果不确定，用 0。

**difficulty（1-5 整数）**：实际操作难度。1=零基础(冲泡/凉拌)，2=简单家常，3=中等(需要掌握火候/手法)，4=有挑战(发酵/精确控温)，5=很难(高级技法)。考虑刀工、火候、调味的精细度，**忽略时间长短**(发酵慢但不难)。

**effortMinutes（整数,分钟）**：实际需要人手操作的总分钟数(不算等待/发酵/烤箱里的时间)。比如"和面静置 1 小时"实际人手只需 5 分钟,effortMinutes=5。这是估"占人时间"的指标,跟 cookTime 不一样。

如果只有一道菜，数组里就只放一条。所有内容使用中文。`;

function parseRecipeJson(text) {
  const jsonMatch = text.trim().match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  return JSON.parse(jsonMatch[0]);
}

const MAX_IMAGES = 6;

async function fetchImageBlock(url) {
  try {
    const r = await fetch(url, { headers: { 'Referer': 'https://www.xiaohongshu.com/' } });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    const mediaType = r.headers.get('content-type') || 'image/jpeg';
    return {
      type: 'image',
      source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') },
    };
  } catch (_) { return null; }
}

// Auth middleware: require Bearer token, attach { client, userId } to req.
async function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: '未登录' });
  try {
    const client = clientForUser(token);
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: '登录已过期，请重新登录' });
    req.userId = data.user.id;
    req.userEmail = data.user.email;
    req.client = client;
    next();
  } catch (e) {
    return res.status(401).json({ error: '认证失败：' + e.message });
  }
}

// 与 frontend/src/App.jsx 的 XHS_URL_RE 规则一致。
const XHS_URL_RE = /https?:\/\/(?:[\w-]+\.)*(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn)\/[^\s　-〿＀-￯，。！？【】「」『』〔〕()（）]+/i;
const PARSE_ERROR = '无法解析模型返回内容';
const NO_RECIPE_ERROR = '没有从这条帖子里识别出菜谱';

// 抓帖 → 查重 → 调模型 → 入库，from-link 和快捷指令共用。
// 用 admin client 时必须传 dedupeUserId；用户自己的 client 靠 RLS 限定，不传。
async function extractFromLink({ client, userId, url, folderId, dedupeUserId }) {
  const post = await fetchXhsPost(url);

  const existing = await findRecipesBySource(client, post.sourceUrl, post.noteId, dedupeUserId);
  if (existing.length > 0) {
    return { recipes: existing, count: existing.length, duplicate: true };
  }

  const imageUrls = (post.images || []).slice(0, MAX_IMAGES);
  const imageBlocks = (await Promise.all(imageUrls.map(fetchImageBlock))).filter(Boolean);

  // 视频帖：抽取逐帧截图，把视频里的字幕/步骤喂给模型（治本，避免编造）。
  // 抽帧失败（如服务器无 ffmpeg）时降级为仅用配图，不阻断提取。
  let frameBlocks = [];
  if (post.type === 'video' && post.videoUrl) {
    try {
      frameBlocks = await extractVideoFrames(post.videoUrl);
    } catch (e) {
      console.warn('视频抽帧失败，降级为仅用图片：', e.message);
    }
  }

  const idxHint = imageBlocks.length > 0
    ? `配图共 ${imageBlocks.length} 张（index 0 到 ${imageBlocks.length - 1}），imageIndex 只能从这些配图里选。`
    : '本帖无可用配图，imageIndex 一律填 0。';
  const frameHint = frameBlocks.length > 0
    ? `另附 ${frameBlocks.length} 张视频逐帧截图（紧随配图之后），是步骤和调料的主要来源，请逐帧阅读字幕、以视频内容为准；这些截图不参与 imageIndex。`
    : '';

  const content = [
    ...imageBlocks,
    ...frameBlocks,
    {
      type: 'text',
      text: `${RECIPE_PROMPT}\n\n---\n帖子标题：${post.title}\n作者：${post.author}\n正文：${post.desc}\n\n${idxHint}${frameHint}`,
    },
  ];

  const message = await anthropic.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 4096,
    messages: [{ role: 'user', content }],
  });

  const parsed = parseRecipeJson(message.content[0].text);
  if (!parsed) throw new Error(PARSE_ERROR);

  // 模型没认出菜谱时不落库，避免存下"未命名菜谱"空记录
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.recipes) ? parsed.recipes : [parsed];
  const recipes = list.filter((r) => r?.title || r?.ingredients?.length || r?.steps?.length);
  if (recipes.length === 0) throw new Error(NO_RECIPE_ERROR);

  const saved = [];
  for (const r of recipes) {
    const idx = Number.isInteger(r.imageIndex) ? r.imageIndex : 0;
    const dishImage = imageUrls[idx] || post.coverImage || null;
    const mirrored = dishImage ? await mirrorImage(dishImage) : null;
    const row = await insertRecipe(client, userId, {
      ...r,
      folderId,
      sourceUrl: post.sourceUrl,
      videoUrl: post.videoUrl,
      coverImage: mirrored,
      author: post.author,
    });
    saved.push(row);
  }

  return { recipes: saved, count: saved.length };
}

app.post('/api/recipe/from-link', requireAuth, async (req, res) => {
  const text = (req.body?.url || '').trim();
  let folderId = req.body?.folderId || null;
  if (!text) return res.status(400).json({ error: '缺少链接' });
  // 只接受小红书链接：服务器会带着小红书 cookies 去请求，不能让它访问任意网址
  const url = text.match(XHS_URL_RE)?.[0];
  if (!url) return res.status(400).json({ error: '只支持小红书链接' });

  try {
    // Always run ensureDefaultFolder — it backfills orphan recipes into the
    // default folder, even when the client supplies an explicit folderId.
    const def = await ensureDefaultFolder(req.client, req.userId);
    if (!folderId) folderId = def.id;

    const result = await extractFromLink({ client: req.client, userId: req.userId, url, folderId });
    res.json({ success: true, ...result });
  } catch (err) {
    console.error(err);
    res.status(err.message === NO_RECIPE_ERROR ? 422 : 500).json({ error: err.message });
  }
});

const MAX_SCREENSHOTS = 9;
const SCREENSHOT_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function screenshotsError(images) {
  if (!Array.isArray(images) || images.length === 0) return '请至少上传一张截图';
  if (images.length > MAX_SCREENSHOTS) return `最多上传 ${MAX_SCREENSHOTS} 张截图`;
  for (const img of images) {
    if (!SCREENSHOT_TYPES.includes(img?.mediaType)) return '只支持 JPG、PNG、WebP 图片';
    if (typeof img.data !== 'string' || !BASE64_RE.test(img.data)) return '图片数据缺失或格式错误';
  }
  return null;
}

app.post('/api/recipe/from-screenshots', requireAuth, async (req, res) => {
  const images = req.body?.images;
  let folderId = req.body?.folderId || null;
  const invalid = screenshotsError(images);
  if (invalid) return res.status(400).json({ error: invalid });
  if (folderId && typeof folderId !== 'string') return res.status(400).json({ error: '文件夹参数错误' });

  try {
    const def = await ensureDefaultFolder(req.client, req.userId);
    if (!folderId) folderId = def.id;

    const hint = `这些是用户上传的截图（不是原帖配图），请忽略界面按钮和评论区，只提取菜谱内容。截图共 ${images.length} 张（index 0 到 ${images.length - 1}），imageIndex 请选最能代表成品的一张。如果截图里没有任何菜谱，返回 {"recipes": []}。`;
    const content = [
      ...images.map((img) => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.data },
      })),
      { type: 'text', text: `${RECIPE_PROMPT}\n\n---\n${hint}` },
    ];

    const message = await anthropic.messages.create({
      model: 'claude-opus-4-7',
      max_tokens: 4096,
      messages: [{ role: 'user', content }],
    });

    const text = message.content[0]?.text?.trim() || '';
    let parsed = null;
    try {
      parsed = /^\[\s*\]$/.test(text) ? { recipes: [] } : parseRecipeJson(text);
    } catch (e) {
      console.warn('模型返回的 JSON 无法解析：', e.message);
    }
    if (!parsed) return res.status(500).json({ error: '无法解析模型返回内容' });

    const recipes = (Array.isArray(parsed.recipes) ? parsed.recipes : [parsed])
      .filter((r) => r?.title || r?.ingredients?.length || r?.steps?.length);
    if (recipes.length === 0) return res.status(422).json({ error: '没有从截图中识别出菜谱' });

    const saved = [];
    for (const r of recipes) {
      const idx = Number.isInteger(r.imageIndex) && images[r.imageIndex] ? r.imageIndex : 0;
      let coverImage = null;
      try {
        coverImage = await uploadImage(Buffer.from(images[idx].data, 'base64'), images[idx].mediaType);
      } catch (e) {
        console.warn('截图封面上传失败：', e.message);
      }
      const row = await insertRecipe(req.client, req.userId, {
        ...r,
        folderId,
        sourceUrl: null,
        videoUrl: null,
        coverImage,
        author: null,
      });
      saved.push(row);
    }

    res.json({ success: true, recipes: saved, count: saved.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '识别失败，请稍后重试' });
  }
});

app.get('/api/recipes', requireAuth, async (req, res) => {
  try {
    res.json({ recipes: await listRecipes(req.client, req.query.folder || null) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/recipes/backfill-covers', requireAuth, async (req, res) => {
  try {
    const rows = await listAllRecipeIdsAndCovers(req.client);
    const supaPrefix = `${process.env.SUPABASE_URL}/storage/v1/object/public/recipe-covers/`;
    const refresh = req.query.refresh === '1' || req.body?.refresh === true;
    let migrated = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of rows) {
      if (!row.cover_image || row.cover_image.startsWith(supaPrefix)) {
        skipped++;
        continue;
      }
      // Try mirroring the saved URL first.
      let mirrored = await mirrorImage(row.cover_image);
      // If that failed (returned the same URL) and refresh=1, re-fetch from XHS.
      if (refresh && mirrored === row.cover_image && row.source_url) {
        try {
          const post = await fetchXhsPost(row.source_url);
          const fresh = post.coverImage || (post.images && post.images[0]);
          if (fresh) mirrored = await mirrorImage(fresh);
        } catch (e) {
          console.warn('refresh failed for', row.source_url, e.message);
        }
      }
      if (mirrored && mirrored !== row.cover_image) {
        await updateRecipeCover(req.client, row.id, mirrored);
        migrated++;
      } else {
        failed++;
      }
    }
    res.json({ migrated, skipped, failed, total: rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/folders', requireAuth, async (req, res) => {
  try {
    let folders = await listFolders(req.client, req.userId);
    if (folders.length === 0) {
      const def = await ensureDefaultFolder(req.client, req.userId);
      folders = [def];
    }
    res.json({ folders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/folders/:id/members', requireAuth, async (req, res) => {
  try {
    // Verify caller can access this folder (RLS-scoped client check).
    const { data: f } = await req.client.from('folders').select('id').eq('id', req.params.id).maybeSingle();
    if (!f) return res.status(404).json({ error: '未找到或无权限' });
    const result = await getFolderMembers(adminClient(), req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/folders/:id/members/:userId', requireAuth, async (req, res) => {
  try {
    // Only the owner may remove members.
    const { data: f } = await req.client
      .from('folders')
      .select('owner_id')
      .eq('id', req.params.id)
      .maybeSingle();
    if (!f || f.owner_id !== req.userId) return res.status(403).json({ error: '只有文件夹拥有者可以移除成员' });
    const ok = await removeFolderMember(adminClient(), req.params.id, req.params.userId);
    if (!ok) return res.status(404).json({ error: '该成员不存在' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/lookup', requireAuth, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
    if (ids.length === 0) return res.json({ users: {} });
    const users = await getUserProfiles(adminClient(), ids);
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/folders/:id/invite', requireAuth, async (req, res) => {
  try {
    const role = req.body?.role === 'viewer' ? 'viewer' : 'editor';
    const ttlDays = Number.isFinite(+req.body?.ttlDays) ? +req.body.ttlDays : 7;
    const invite = await createInvite(req.client, req.userId, req.params.id, role, ttlDays);
    res.json({ invite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public invite preview (so unlogged users can see what they're accepting).
app.get('/api/invites/:token', async (req, res) => {
  try {
    const invite = await readInvite(adminClient(), req.params.token);
    if (!invite) return res.status(404).json({ error: '邀请不存在' });
    if (invite.expired) return res.status(410).json({ error: '邀请已过期' });
    res.json({ invite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/invites/:token/accept', requireAuth, async (req, res) => {
  try {
    const result = await acceptInvite(adminClient(), req.userId, req.params.token);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/folders', requireAuth, async (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '缺少文件夹名称' });
  try {
    res.json({ folder: await createFolder(req.client, req.userId, name) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/folders/reorder', requireAuth, async (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '缺少 ids' });
    await reorderFolders(req.client, req.userId, ids);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/folders/:id', requireAuth, async (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '缺少新名称' });
  try {
    const folder = await renameFolder(req.client, req.params.id, name);
    if (!folder) return res.status(404).json({ error: '未找到' });
    res.json({ folder });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/folders/:id', requireAuth, async (req, res) => {
  try {
    const ok = await deleteFolder(req.client, req.params.id);
    if (!ok) return res.status(404).json({ error: '未找到' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/recipes/:id/folder', requireAuth, async (req, res) => {
  try {
    const updated = await moveRecipe(req.client, req.params.id, req.body?.folderId || null);
    if (!updated) return res.status(404).json({ error: '未找到' });
    res.json({ recipe: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/recipes/:id', requireAuth, async (req, res) => {
  try {
    const updated = await updateRecipeTitle(req.client, req.params.id, req.body?.title || '');
    if (!updated) return res.status(404).json({ error: '未找到' });
    res.json({ recipe: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/recipes/batch/move', requireAuth, async (req, res) => {
  try {
    const { ids, folderId } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '至少选择一条食谱' });
    const results = await Promise.all(ids.map(id => moveRecipe(req.client, id, folderId || null)));
    res.json({ moved: results.filter(r => r).length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/recipes/batch/delete', requireAuth, async (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '至少选择一条食谱' });
    const results = await Promise.all(ids.map(id => deleteRecipe(req.client, id)));
    res.json({ deleted: results.filter(Boolean).length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/recipes/:id', requireAuth, async (req, res) => {
  try {
    let recipe = await getRecipe(req.client, req.params.id);
    if (!recipe) {
      // 兜底：若食谱属于把计划分享给我的某位 owner，允许只读访问。
      const admin = adminClient();
      const sharedOwnerIds = await listSharedOwners(admin, req.userId);
      if (sharedOwnerIds.length > 0) {
        const candidate = await getRecipe(admin, req.params.id);
        if (candidate && sharedOwnerIds.includes(candidate.userId)) {
          recipe = candidate;
        }
      }
    }
    if (!recipe) return res.status(404).json({ error: '未找到' });
    res.json({ recipe });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/recipes/:id', requireAuth, async (req, res) => {
  try {
    const ok = await deleteRecipe(req.client, req.params.id);
    if (!ok) return res.status(404).json({ error: '未找到' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/plans', requireAuth, async (req, res) => {
  try {
    const fromDate = req.query.from || null;
    const toDate = req.query.to || null;

    // 查询用户自己的计划
    const ownPlans = await listPlans(req.client, fromDate, toDate);
    const plansWithOwner = ownPlans.map(p => ({ ...p, ownerId: req.userId }));

    // 查询用户作为成员能访问的其他owner的计划
    const admin = adminClient();
    const sharedOwnerIds = await listSharedOwners(admin, req.userId);
    let allPlans = plansWithOwner;

    for (const ownerId of sharedOwnerIds) {
      let q = admin
        .from('meal_plans')
        .select('id, plan_date, cooked, recipe_id, recipes(id, title, description, cover_image, prep_time, cook_time, servings, ingredients, difficulty, effort_minutes)')
        .eq('user_id', ownerId)
        .order('plan_date', { ascending: true });
      if (fromDate) q = q.gte('plan_date', fromDate);
      if (toDate) q = q.lte('plan_date', toDate);
      const { data, error } = await q;

      if (!error && data) {
        const ownerPlans = (data || []).map((p) => ({
          id: p.id,
          date: p.plan_date,
          cooked: !!p.cooked,
          recipeId: p.recipe_id,
          recipe: p.recipes ? {
            id: p.recipes.id,
            title: p.recipes.title,
            description: p.recipes.description,
            coverImage: p.recipes.cover_image,
            prepTime: p.recipes.prep_time,
            cookTime: p.recipes.cook_time,
            servings: p.recipes.servings,
            ingredients: p.recipes.ingredients || [],
            difficulty: p.recipes.difficulty,
            effortMinutes: p.recipes.effort_minutes,
          } : null,
          ownerId,
        }));
        allPlans = allPlans.concat(ownerPlans);
      }
    }

    res.json({ plans: allPlans });
    // 后台异步评估未评分的菜谱，不阻塞用户请求
    (async () => {
      try {
        const { data, error } = await req.client.from('recipes').select('*').is('difficulty', null);
        if (error || !data) return;
        for (const row of data) {
          try {
            const score = await evaluateRecipe({
              title: row.title,
              ingredients: row.ingredients,
              steps: row.steps,
              cookTime: row.cook_time,
              prepTime: row.prep_time,
            });
            if (!score) continue;
            await req.client.from('recipes')
              .update({ difficulty: score.difficulty, effort_minutes: score.effortMinutes })
              .eq('id', row.id);
          } catch (_) {}
        }
      } catch (_) {}
    })();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/plans', requireAuth, async (req, res) => {
  const recipeId = req.body?.recipeId;
  const date = req.body?.date;
  const mealType = req.body?.mealType || 'dinner';
  if (!recipeId || !date) return res.status(400).json({ error: '缺少 recipeId 或 date' });
  try {
    const plan = await createPlan(req.client, req.userId, recipeId, date, mealType);
    res.json({ plan, duplicate: !plan });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/plans/:id', requireAuth, async (req, res) => {
  try {
    const cooked = !!req.body?.cooked;
    const plan = await updatePlanCooked(req.client, req.params.id, cooked);
    if (!plan) return res.status(404).json({ error: '未找到' });
    res.json({ plan });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/plans/invite', requireAuth, async (req, res) => {
  try {
    const role = req.body?.role === 'viewer' ? 'viewer' : 'editor';
    const ttlDays = Number.isFinite(+req.body?.ttlDays) ? +req.body.ttlDays : 7;
    const dates = Array.isArray(req.body?.dates) ? req.body.dates : null;
    const invite = await createPlanInvite(req.client, req.userId, role, ttlDays, dates);
    res.json({ invite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/plan-invites/:token', async (req, res) => {
  try {
    const invite = await readPlanInvite(adminClient(), req.params.token);
    if (!invite) return res.status(404).json({ error: '邀请不存在' });
    if (invite.expired) return res.status(410).json({ error: '邀请已过期' });
    res.json({ invite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/plan-invites/:token/accept', requireAuth, async (req, res) => {
  try {
    const result = await acceptPlanInvite(adminClient(), req.userId, req.params.token);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/plans/members', requireAuth, async (req, res) => {
  try {
    const members = await listPlanMembers(adminClient(), req.userId);
    res.json({ members });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/plans/members/:userId', requireAuth, async (req, res) => {
  try {
    const ok = await removePlanMember(adminClient(), req.userId, req.params.userId);
    if (!ok) return res.status(404).json({ error: '该成员不存在' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/plans/:id', requireAuth, async (req, res) => {
  try {
    const ok = await deletePlan(req.client, req.params.id);
    if (!ok) return res.status(404).json({ error: '未找到' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const EVAL_PROMPT = `下面是一道菜的食材和步骤,请严格输出 JSON(不要 markdown):
{"difficulty": 1-5 整数, "effortMinutes": 整数}

difficulty 评分标准：1=零基础(冲泡/凉拌), 2=简单家常, 3=中等(掌握火候/手法), 4=有挑战(发酵/精确控温), 5=很难(高级技法)。考虑刀工/火候/调味,**忽略时间长短**(发酵慢但不难)。

effortMinutes：实际人手操作的总分钟数(不算等待/发酵/烤箱里的时间)。`;

async function evaluateRecipe(recipe) {
  const text = `菜名:${recipe.title || '?'}
食材:
${(recipe.ingredients || []).map(i => `- ${i.name} ${i.amount || ''} ${i.notes || ''}`).join('\n')}
步骤:
${(recipe.steps || []).map((s, i) => `${i + 1}. ${s.description}${s.tips ? ' [小贴士:' + s.tips + ']' : ''}`).join('\n')}
原烹饪时间:${recipe.cookTime || '未知'}, 准备:${recipe.prepTime || '未知'}`;
  const message = await anthropic.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 256,
    messages: [{ role: 'user', content: EVAL_PROMPT + '\n\n' + text }],
  });
  const json = parseRecipeJson(message.content[0].text);
  if (!json) return null;
  return {
    difficulty: Number.isInteger(json.difficulty) ? Math.max(1, Math.min(5, json.difficulty)) : null,
    effortMinutes: Number.isInteger(json.effortMinutes) ? Math.max(0, json.effortMinutes) : null,
  };
}

app.post('/api/recipes/:id/evaluate', requireAuth, async (req, res) => {
  try {
    const recipe = await getRecipe(req.client, req.params.id);
    if (!recipe) return res.status(404).json({ error: '未找到' });
    const score = await evaluateRecipe(recipe);
    if (!score) return res.status(500).json({ error: '评估失败' });
    const { error } = await req.client
      .from('recipes')
      .update({ difficulty: score.difficulty, effort_minutes: score.effortMinutes })
      .eq('id', recipe.id);
    if (error) throw new Error(error.message);
    res.json({ score });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 一键评估当前用户所有未评分的菜谱(后台串行,避免速率限制)
app.post('/api/recipes/evaluate-all', requireAuth, async (req, res) => {
  try {
    const { data, error } = await req.client
      .from('recipes')
      .select('*')
      .is('difficulty', null);
    if (error) throw new Error(error.message);
    const list = data || [];
    let done = 0, failed = 0;
    for (const row of list) {
      try {
        const score = await evaluateRecipe({
          title: row.title,
          ingredients: row.ingredients,
          steps: row.steps,
          cookTime: row.cook_time,
          prepTime: row.prep_time,
        });
        if (!score) { failed++; continue; }
        await req.client
          .from('recipes')
          .update({ difficulty: score.difficulty, effort_minutes: score.effortMinutes })
          .eq('id', row.id);
        done++;
      } catch (_) { failed++; }
    }
    res.json({ total: list.length, done, failed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── 苹果快捷指令 ────────────────────────────────────────────────────────────
// 个人令牌只在 /api/shortcut/save 里识别，requireAuth 不接受它。
const TOKEN_PREFIX = 'mrr_';
// iOS 请求约 60 秒超时，超过这个时间就先回 202，后台继续处理。
const SHORTCUT_WAIT_MS = 25_000;
// `${userId} ${link}` → 处理中的任务。仅单进程内有效。
const shortcutJobs = new Map();

app.get('/api/shortcut/token', requireAuth, async (req, res) => {
  try {
    res.json({ token: await getApiToken(adminClient(), req.userId) });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: '读取令牌失败' });
  }
});

app.post('/api/shortcut/token', requireAuth, async (req, res) => {
  try {
    const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
    await saveApiToken(adminClient(), req.userId, token);
    res.json({ token });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: '生成令牌失败' });
  }
});

async function saveFromShortcut(userId, url) {
  const client = adminClient();
  const folder = await getOrCreateOwnFolder(client, userId);
  const { recipes, count, duplicate } = await extractFromLink({
    client, userId, url, folderId: folder.id, dedupeUserId: userId,
  });
  if (duplicate) return '这篇之前已经保存过了';
  return count === 1 ? `已保存「${recipes[0].title || '未命名菜谱'}」` : `已保存 ${count} 道菜`;
}

// 返回的 Promise 不会 reject，回了 202 之后出错也只记日志。
// 同一用户同一链接正在处理时，复用那个任务。
function startShortcutJob(userId, url) {
  const key = `${userId} ${url}`;
  let job = shortcutJobs.get(key);
  if (!job) {
    job = saveFromShortcut(userId, url)
      .then((message) => ({ status: 200, success: true, message }))
      .catch((err) => {
        console.error('[shortcut] 提取失败', userId, url, err);
        const readable = err instanceof XhsFetchError || err.message === PARSE_ERROR || err.message === NO_RECIPE_ERROR;
        return { status: 500, success: false, message: readable ? err.message : '保存失败，请稍后重试' };
      })
      .finally(() => shortcutJobs.delete(key));
    shortcutJobs.set(key, job);
  }
  return job;
}

app.post('/api/shortcut/save', async (req, res) => {
  const reply = (status, success, message) => res.status(status).json({ success, message });
  try {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const userId = token.startsWith(TOKEN_PREFIX) ? await findUserIdByApiToken(adminClient(), token) : null;
    if (!userId) return reply(401, false, '令牌无效，请到网页重新生成');

    const text = req.body?.url;
    const url = typeof text === 'string' ? text.match(XHS_URL_RE)?.[0] : null;
    if (!url) return reply(400, false, '没有找到小红书链接');

    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, SHORTCUT_WAIT_MS, { status: 202, success: true, message: '已收到，稍后在网页查看' });
    });
    const result = await Promise.race([startShortcutJob(userId, url), timeout]);
    clearTimeout(timer);
    reply(result.status, result.success, result.message);
  } catch (err) {
    console.error('[shortcut]', err.message);
    reply(500, false, '保存失败，请稍后重试');
  }
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ id: req.userId, email: req.userEmail });
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Recipe API running on http://localhost:${PORT}`));
