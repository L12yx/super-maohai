/**
 * 超级毛孩子 · 本地 AI 中转服务
 * 启动：node server.js      访问：http://127.0.0.1:8000
 *
 * 安全约定：
 *  1) API Key 只从 .env 或环境变量读取，源码里不出现
 *  2) 静态资源只暴露 index.html 和 assets/，不暴露 server.js / .env / 备份文件 / 日志
 *  3) 只接受来自本机 8000 页面的请求（同源校验 + 简单 IP 限流）
 *  4) 出错只返回友好文案，不把堆栈或密钥回传给浏览器
 */
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT) || 8000;
const ROOT = __dirname;

/* ---------- 极简 .env 读取（不引入新依赖，环境变量优先） ---------- */
function readEnvFile(){
  const p = path.join(ROOT, '.env');
  if(!fs.existsSync(p)) return {};
  const out = {};
  fs.readFileSync(p, 'utf8').split(/\r?\n/).forEach(line => {
    const s = line.trim();
    if(!s || s.startsWith('#')) return;
    const i = s.indexOf('=');
    if(i > 0) out[s.slice(0, i).trim()] = s.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
  });
  return out;
}
const cfg = { ...readEnvFile(), ...process.env };
const GLM_API_KEY = cfg.GLM_API_KEY || '';
const GLM_URL = cfg.GLM_URL || 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const MODEL_NAME = cfg.GLM_MODEL || 'glm-4-flash';
if(!GLM_API_KEY) console.warn('⚠ 未读取到 GLM_API_KEY：请在 .env 中配置；此时接口返回失败，前端自动走模拟回复。');

/* ---------- 中间件 ---------- */
app.use(express.json({ limit: '30mb' }));   // 放宽请求体：识图时前端会带压缩后的图片 base64

// 来源校验：允许本机页面、localhost、双击打开(file:// 的 Origin 为 null)，
// 以及部署后的 Render 域名（*.onrender.com）；其余外部站点拒绝。
app.use('/api', (req, res, next) => {
  const origin = req.get('origin') || '';
  const local = /^http:\/\/(127\.0\.0\.1|localhost):8000$/;
  const render = /^https:\/\/[a-z0-9-]+\.onrender\.com$/i;
  if(origin && origin !== 'null' && !local.test(origin) && !render.test(origin)){
    return res.status(403).json({ ok:false, content:'来源不被允许' });
  }
  if(origin) res.setHeader('Access-Control-Allow-Origin', origin === 'null' ? 'null' : origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if(req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// 简易限流：同一 IP 每分钟最多 20 次，避免额度被刷
const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000).unref();
app.use('/api', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const n = (hits.get(ip) || 0) + 1;
  hits.set(ip, n);
  if(n > 20) return res.status(429).json({ ok:false, content:'请求太频繁，请稍后再试' });
  next();
});

/* ---------- AI 接口 ---------- */
app.post('/api/chat', async (req, res) => {
  const { message, dogInfo, history, images, healthInfo, mode } = req.body || {};
  if(typeof message !== 'string' || !message.trim() || message.length > 500){
    return res.status(400).json({ ok:false, content:'提问内容不合法' });
  }
  if(!GLM_API_KEY){
    return res.json({ ok:false, content:'服务端未配置 GLM_API_KEY' });
  }

  try {
    const isKnow = mode === 'know';
    let systemPrompt, baseUserText;

    if(isKnow){
      // 知识库通用科普：不绑定具体宠物档案
      systemPrompt = `你是猫狗喂养科普助手，只回答狗、猫相关的喂养、护理、禁忌食物、日常照顾等基础科普问题；不做疾病确诊，不开处方。
请严格按下面格式回答：
1. 开头一句总述，说明这个问题的总体情况。
2. 正文用数字编号分点列出，一般 2~4 点。每点结构：序号. **要点名称**：一句具体说明。要点名称自己概括（例如"能不能吃""喂食注意""误食处理"），用两个星号前后包住；禁止出现"小标题"三个字，禁止多写星号；每点内部不要再加二级破折号罗列。讲清风险或好处，给出明确结论。
3. 分点之后可补一句简短总结。
4. 结尾单独一行，固定为：**提醒**：以上内容仅科普参考，不能替代兽医诊断，宠物生病请及时就医。

要求：
- 语言简洁口语化，不要 markdown 大标题，不要分点以外的多余排版
- 信息不足无法判断时直接说明，不要编造结论，依然保持上面格式
- 与猫狗喂养护理无关的问题，礼貌说明只回答宠物相关问题
- 历史对话仅供参考，不要照搬上一次回答的措辞和结论`;
      // 危险食物（巧克力/葡萄/木糖醇/洋葱/大蒜/韭菜/夏威夷果）→ 升级紧急提醒话术
      if(/巧克力|可可|葡萄|葡萄干|木糖醇|洋葱|大蒜|韭菜|夏威夷果/.test(message)){
        systemPrompt += '\n【紧急升级】用户问到的是高危毒食物：必须明确点出中毒风险、说明有毒成分与伤害、给出紧急处理步骤并优先建议立即联系兽医，严禁说"可以少量吃"。';
      }
      baseUserText = message;
    } else {
      // 档案描述：猫狗通用 + 年龄参考
      const name  = dogInfo?.name  || '它';
      const type  = dogInfo?.type === 'cat' ? '猫咪' : '狗狗';
      const breed = dogInfo?.breed || type;
      const y = Number(dogInfo?.age) || 0;
      const m = Number(dogInfo?.ageMonth) || 0;
      const ageDesc = (y && m) ? `${y}岁${m}个月` : y ? `${y}岁` : m ? `${m}个月` : '未知年龄';
      const weightVal = Number(dogInfo?.weight) || 0;
      const weightDesc = weightVal ? `${weightVal}kg` : '体重未提供';
      const openPhrase = `${name}这只${ageDesc}的${breed}`;

      // 危险食物命中 → 紧急场景；否则普通场景
      const isDanger = /巧克力|可可|葡萄|葡萄干|木糖醇|洋葱|大蒜|韭菜|夏威夷果/.test(message);
      // 既往病历摘要（就诊病历记录）：有则作为背景，让回答结合病史
      const medList = Array.isArray(dogInfo?.medical) ? dogInfo.medical : [];
      const medText = medList.map(r => {
        if(!r || typeof r !== 'object') return '';
        return [r.date && '日期' + r.date, r.hospital && '医院' + r.hospital,
          r.condition && '病症' + r.condition, r.medicine && '用药' + r.medicine,
          r.note && '医嘱' + r.note].filter(Boolean).join('，');
      }).filter(Boolean).slice(0, 3).join('；');

      const profile = `品种${breed}、年龄${ageDesc}、体重${weightDesc}`;

      if(isDanger){
        systemPrompt = `你是宠物健康助手。当前宠物档案：${profile}。回答必须优先结合这个档案给出个性化判断。
【强制回答格式】严格只输出下面内容，每条模块之间必须空一行：
${name}这只${breed}的情况，帮你看了一下：

✅ 参考判断：结合【${profile}】，直接点明风险等级（存在中毒风险，需要紧急处理），简短直白

🔍 观察依据：说明有毒成分、会造成哪些伤害

⚠️ 补充提示：明确紧急操作步骤，优先建议联系兽医，不要自行乱处理

本 AI 分析仅参考，不能替代执业兽医诊断，情况严重请及时就医。

【硬性规则】
1. ✅🔍⚠️ 三条模块之间各空一行，除此之外不要多写任何段落、总结、客套话。
2. 这是误食/危险食物场景，必须升级紧急提醒话术，结论明确、不模糊。
3. 免责只在最后单独一行出现一次，正文绝不重复。
4. 历史旧答案作废，针对本次问题重新分析。`;
      } else {
        systemPrompt = `你是宠物健康助手。当前宠物档案：${profile}。回答必须优先结合这个档案（品种、年龄、体重）给出个性化建议，而不是通用答案。
【强制回答格式】严格只输出下面内容，每条模块之间必须空一行：
${name}这只${breed}的情况，帮你看了一下：

✅ 参考判断：结合【${profile}】，给出简短结论（可以少量喂食 / 不建议喂食）

🔍 观察依据：讲清楚原理、影响因素，简洁，不要长篇大论

⚠️ 补充提示：专属喂食规则、禁忌、注意事项，包含适合它的喂食量、试吃要求

本 AI 分析仅参考，不能替代执业兽医诊断，情况严重请及时就医。

【硬性规则】
1. ✅🔍⚠️ 三条模块之间各空一行，除此之外不要多写任何段落、总结、客套话。
2. 结论优先、简短直白，禁止空洞套话。
3. 免责只在最后单独一行出现一次，正文绝不重复。
4. 上传图片时识图判断写进参考判断；纯文字只按食材/养护本身回答。
5. 历史旧答案作废，换新问题必须给新结论，禁止照搬。`;
      }

      // 健康台账只在用户问健康数据类问题时才读取并随请求带上
      const healthText = (typeof healthInfo === 'string' && healthInfo.trim()) ? healthInfo.trim() : '';
      const askHealth = /体重|疫苗|驱虫|病史|健康台账|就诊|体检|打针|用药/.test(message);
      // 既往病历始终作为背景带上，让 AI 结合病史给个性化建议
      const medLine = medText ? `\n【既往病历】${medText}` : '';
      baseUserText = (askHealth && healthText)
        ? `健康台账：${healthText}${medLine}\n【本次新问题】${message}`
        : `${medLine ? medLine.replace(/^\n/,'') + '\n' : ''}【本次新问题】${message}`;
    }

    // 清洗多轮历史：限制条数与单条长度，角色合法才保留，防止脏数据/超长上下文
    const safeHistory = (Array.isArray(history) ? history : [])
      .slice(-8)
      .map(h => {
        const role = (h && (h.role === 'assistant' || h.role === 'user')) ? h.role : null;
        let content = (h && typeof h.content === 'string') ? h.content.trim() : '';
        // 历史只留「问过什么」，绝不保留 AI 旧答案的任何结论文字，杜绝照抄上一轮
        if(role === 'assistant'){
          content = '（历史回复，内容作废，禁止参考其结论）';
        } else {
          content = '（历史提问）' + content.replace(/（用户此前上传过图片）/g, '').slice(0, 100);
        }
        return { role, content };
      })
      .filter(h => h.role && h.content);

    // 识图分支：GLM-4V 需要 content 为 [文字, 图片...] 数组
    const hasImages = Array.isArray(images) && images.length > 0;
    let messages, modelToUse, timeoutMs;
    if(hasImages){
      const imageParts = images.slice(0, 3).map(src => {
        const s = String(src || '');
        // 接受前端传来的 dataURL；只放行 jpeg/png，避免注入其它类型
        if(/^data:image\/(jpeg|png);base64,/i.test(s)) return { type:'image_url', image_url:{ url:s } };
        return null;
      }).filter(Boolean);
      if(!imageParts.length) throw new Error('图片格式不被识别');
      messages = [
        { role:'system', content: systemPrompt + '\n本次用户上传了照片：识图判断结果写进✅参考判断；🔍 结合照片细节与档案；⚠️ 按上面的场景规则写（普通场景写喂食规则，危险场景写紧急步骤）。' },
        ...safeHistory,
        { role:'user', content: [{ type:'text', text:baseUserText }, ...imageParts] }
      ];
      modelToUse = process.env.GLM_VISION_MODEL || 'glm-4v-flash';
      timeoutMs = 45000;
    } else {
      messages = [
        { role:'system', content:systemPrompt },
        ...safeHistory,
        { role:'user', content:baseUserText }
      ];
      modelToUse = MODEL_NAME;
      timeoutMs = 25000;
    }

    const resp = await axios.post(GLM_URL, {
      model: modelToUse,
      messages: messages,
      temperature: 0.3
    }, {
      headers: {
        'Authorization': `Bearer ${GLM_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: timeoutMs
    });

    const content = resp.data?.choices?.[0]?.message?.content;
    if(!content) throw new Error('模型返回为空');
    res.json({ ok:true, content });
  } catch(e) {
    // 只打印简述到服务端控制台，不把堆栈或密钥返回给浏览器
    const status = e.response?.status ? `HTTP ${e.response.status}` : e.code || e.message;
    console.error('[GLM] 调用失败：', status);
    // 把失败原因带回前端，便于聊天区提示（仍是友好文案，不含密钥/堆栈）
    const tip = status === 'ECONNABORTED' ? 'AI 请求超时' :
      (e.response?.status === 429 ? '请求太频繁，请稍后再试' :
      (e.response?.status === 401 ? 'API Key 无效' : 'AI 服务暂时不可用'));
    res.json({ ok:false, content:tip });
  }
});

/* ---------- 只暴露必要静态文件 ---------- */
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.use('/assets', express.static(path.join(ROOT, 'assets')));

// 兜底 404：server.js / .env / 备份 HTML / 记忆日志等一律不会被下载
app.use((req, res) => res.status(404).send('Not found'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`服务已启动：http://0.0.0.0:${PORT}`);
});
