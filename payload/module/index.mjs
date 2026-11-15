/**
 * voice-lab：桌面语音小窗的后端。
 *
 * 链路：小窗按住说话 → webm/opus → 这里用 ffmpeg 转 16k 单声道 wav
 *        → DSH 语音识别（sensevoice）→ 文字
 *        → 塞进一个「伪私聊」会话跑一轮（人格/规则/记忆/工具全都走原路径）
 *        → 拦下回复（不让它发到 QQ）→ 合成语音 → 回给小窗播放
 *
 * 为什么用 pseudo chat 而不是 runSystemTurn：
 *   runSystemTurn 走的是 system 会话，而记忆模块对 system 会话**故意不加**上下文
 *   （见 modules/memory/index.js：chat.kind === 'system' ? '' : contextFor(...)）。
 *   用 kind='private' 的伪会话，人格 + 记忆 + 情绪全都照常生效。
 *
 * 为什么不发 QQ：注册 'reply' 过滤器，命中本会话时把文本捕获走并 return null，
 *   hub.deliver() 见到 null 就直接拦下（"扩展模块拦下了这次回复"），不会走发送。
 */
import fs from 'node:fs'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

// 伪会话：chatId 必须和真私聊区分开（否则 reply 过滤器会把 QQ 回复也拦掉），
// 但 userId 必须是主人 QQ —— memory.contextFor() 用 chat.userId 决定
// 读谁的「小档案 / 相处经验 / 说话风格」（personKey = qq:<userId>）。
const VOICE_CHAT_ID = 'private:voice-lab'

// ffmpeg 探测顺序：模块设置 → 环境变量 → PATH → 常见安装位置。
// 发布版不能写死任何人的机器路径，换台机器要能自己找到。
const FFMPEG_ENV = ["AURABOT_FFMPEG", "DSH_FFMPEG", "FFMPEG_PATH"]
const FFMPEG_GUESSES = [
  "C:\\ffmpeg\\bin\\ffmpeg.exe",
  "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe",
]

export default {
  id: 'voice-lab',
  name: '鲸鱼娘通话',
  version: '0.1.0',
  api: 1,
  description: '桌面语音小窗的后端：语音转文字 → 她回话 → 合成语音（说话记录不发到 QQ）',
  defaults: { enabled: true, timeoutSec: 150, withVoice: true, replyToQQ: false },
  settings: [
    { key: 'enabled', label: '开启语音对话', type: 'switch' },
    { key: 'timeoutSec', label: '等她回复的超时(秒)', type: 'number', min: 30, max: 600, step: 10 },
    { key: 'withVoice', label: '回复同时合成语音', type: 'switch' },
    { key: 'replyToQQ', label: '回复发到 QQ（不在面板显示）', type: 'switch' },
  ],

  setup(api) {
    const log = api.log
    const state = { lastUser: '', lastReply: '', lastAt: 0, turns: 0, errors: 0, busy: false, lastError: '' }
    let pending = null

    const cfg = () => { try { return { ...api.settings() } } catch { return {} } }

    let ffCache = { at: 0, p: "" }
    const ffmpegPath = () => {
      if (ffCache.p && Date.now() - ffCache.at < 60000) return ffCache.p
      try {
        const custom = String(cfg().ffmpegPath || '').trim()
        if (custom && fs.existsSync(custom)) return custom
      } catch { /* 忽略 */ }
      for (const k of FFMPEG_ENV) {
        const v = String(process.env[k] || '').trim()
        if (v && fs.existsSync(v)) return v
      }
      // PATH 里的 ffmpeg（Windows 用 where，其它平台用 which）
      try {
        const r = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
        const first = String(r || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0]
        if (first && fs.existsSync(first)) return first
      } catch { /* 没有就继续猜 */ }
      for (const p of FFMPEG_GUESSES) { try { if (fs.existsSync(p)) return p } catch { /* 忽略 */ } }
      return ''
    }
    const ffmpegCached = () => {
      const v = ffmpegPath()
      if (v) ffCache = { at: Date.now(), p: v }
      return v
    }

    /** 跑一段外部命令，收集 stdout/stderr。 */
    function run(cmd, args, timeoutMs = 60000) {
      return new Promise((resolve) => {
        let out = ''
        let err = ''
        let done = false
        const finish = (code) => { if (done) return; done = true; resolve({ code, out, err }) }
        let child
        try { child = spawn(cmd, args, { windowsHide: true }) } catch (e) { return finish(-1) }
        const timer = setTimeout(() => { try { child.kill() } catch { /* 忽略 */ } finish(-2) }, timeoutMs)
        child.stdout?.on('data', (d) => { out += String(d) })
        child.stderr?.on('data', (d) => { err += String(d) })
        child.on('error', () => { clearTimeout(timer); finish(-1) })
        child.on('close', (code) => { clearTimeout(timer); finish(code) })
      })
    }

    /** 任意音频 → 16k 单声道 wav 的字节。 */
    async function toWav16k(inputPath, outPath) {
      const ff = ffmpegCached()
      if (!ff) throw new Error('找不到 ffmpeg')
      // bitexact：不写 LIST/encoder 元数据。DSH 的 WAV 解析器很严，
      // ffmpeg 默认会在 fmt 后插入 LIST 块，它就直接报 "Invalid speech WAV"。
      const base = ['-y', '-hide_banner', '-loglevel', 'error']
      const tryArgs = (extra) => [...base, ...extra, '-i', inputPath,
        '-map_metadata', '-1', '-flags:a', '+bitexact',
        '-ar', '16000', '-ac', '1', '-f', 'wav', outPath]
      let r = await run(ff, tryArgs(['-fflags', '+bitexact']), 120000)
      if (r.code !== 0) {
        // 录音偶尔会给出时间戳断裂/截断的 webm（比如浏览器切块时被打断）。
        // 放宽解码：补时间戳、容忍坏帧，再试一次。
        r = await run(ff, tryArgs(['-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err']), 120000)
      }
      if (r.code !== 0 || !fs.existsSync(outPath)) throw new Error('音频转换失败：' + String(r.err || '').slice(0, 200))
      let buf = fs.readFileSync(outPath)
      // 再用插件自己的 wav 工具规范化一遍（双保险；拿不到就算了）
      try {
        const wav = api.lib?.('voice/wav.js')
        if (wav && typeof wav.toMono16k === 'function') buf = Buffer.from(wav.toMono16k(buf))
      } catch { /* 忽略 */ }
      return buf
    }

    /** 语音识别：返回听到的文字。 */
    async function transcribe(wavBuf) {
      const stt = api.dsh?.get?.('speechToText')
      if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
        throw new Error('DSH 里没有可用的语音识别（插件「语音输入」没开）')
      }
      const snap = typeof stt.snapshot === 'function' ? stt.snapshot() : null
      if (snap && snap.phase && snap.phase !== 'ready') throw new Error('语音识别模型没就绪：' + snap.phase)
      const spec = stt.resolve({ audio: new Uint8Array(wavBuf) })
      const r = await stt.transcribe(spec, AbortSignal.timeout(120000))
      const text = typeof r === 'string' ? r : (r && (r.text || r.transcript))
      return text ? String(text).trim() : ''
    }

    // ---------- 非语音声音识别（猫咪叫 / 音乐 / 环境声） ----------
    // 没有音频模型可用，这里用声学特征 + 规则：
    //   · 谐波度（自相关峰值）区分「有音高的声音」和「噪声」
    //   · 音高均值/波动 + 分段时长 区分 持续音（音乐/唱）和 短促高音（猫叫这类）
    //   · 频谱平坦度 区分 噪声（风声/敲击）和 乐音
    // 目标不是百分百准确，而是「至少知道这不是说话，并能描述像什么」。

    /** 读 16k 单声道 16bit WAV 的 PCM */
    function wavToFloat(wavBuf) {
      const buf = Buffer.from(wavBuf)
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
      let off = 12
      let dataOff = -1
      let dataLen = 0
      while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4)
        const size = dv.getUint32(off + 4, true)
        if (id === 'data') { dataOff = off + 8; dataLen = size; break }
        off += 8 + size + (size % 2)
      }
      if (dataOff < 0) return null
      const n = Math.min(dataLen, buf.length - dataOff) >> 1
      const out = new Float32Array(n)
      for (let i = 0; i < n; i++) out[i] = dv.getInt16(dataOff + i * 2, true) / 32768
      return out
    }

    /** 原地 radix-2 FFT */
    function fft(re, im) {
      const n = re.length
      for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1
        for (; j & bit; bit >>= 1) j ^= bit
        j ^= bit
        if (i < j) { [re[i], re[j]] = [re[j], re[i]];[im[i], im[j]] = [im[j], im[i]] }
      }
      for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len
        const wr = Math.cos(ang)
        const wi = Math.sin(ang)
        for (let i = 0; i < n; i += len) {
          let cr = 1
          let ci = 0
          for (let k = 0; k < len / 2; k++) {
            const ur = re[i + k]
            const ui = im[i + k]
            const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci
            const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr
            re[i + k] = ur + vr
            im[i + k] = ui + vi
            re[i + k + len / 2] = ur - vr
            im[i + k + len / 2] = ui - vi
            const ncr = cr * wr - ci * wi
            ci = cr * wi + ci * wr
            cr = ncr
          }
        }
      }
    }

    /** 逐帧特征 → 汇总 */
    function analyzePcm(x, rate = 16000) {
      const N = 512
      const hop = 256
      const frames = Math.max(1, Math.floor((x.length - N) / hop))
      const win = new Float32Array(N)
      for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1))

      const rmsArr = []
      const flatArr = []
      const centArr = []
      const pitchArr = []
      const harmArr = []

      for (let f = 0; f < frames; f++) {
        const base = f * hop
        let sum = 0
        for (let i = 0; i < N; i++) { const v = x[base + i]; sum += v * v }
        const rms = Math.sqrt(sum / N)
        rmsArr.push(rms)

        // 频谱
        const re = new Float32Array(N)
        const im = new Float32Array(N)
        for (let i = 0; i < N; i++) re[i] = x[base + i] * win[i]
        fft(re, im)
        let logSum = 0
        let linSum = 0
        let centNum = 0
        let centDen = 0
        for (let k = 1; k < N / 2; k++) {
          const p = re[k] * re[k] + im[k] * im[k] + 1e-12
          logSum += Math.log(p)
          linSum += p
          centNum += p * k
          centDen += p
        }
        const flat = Math.exp(logSum / (N / 2 - 1)) / (linSum / (N / 2 - 1) + 1e-12)
        flatArr.push(flat)
        centArr.push(centDen > 0 ? (centNum / centDen) * (rate / N) : 0)

        // 自相关基频（只做谐波度 + 音高）
        if (f % 2 === 0) {
          let best = 0
          let bestLag = 0
          const maxLag = Math.min(320, x.length - base - 1)
          const minLag = 16
          for (let lag = minLag; lag <= maxLag; lag += 1) {
            let s = 0
            let e1 = 0
            let e2 = 0
            for (let i = 0; i < N - 16; i++) {
              const a = x[base + i]
              const b = x[base + i + lag]
              s += a * b
              e1 += a * a
              e2 += b * b
            }
            const norm = s / (Math.sqrt(e1 * e2) + 1e-12)
            if (norm > best) { best = norm; bestLag = lag }
          }
          harmArr.push(best)
          pitchArr.push(bestLag ? rate / bestLag : 0)
        }
      }

      const maxRms = Math.max(...rmsArr)
      const active = rmsArr.map((v) => v > Math.max(maxRms * 0.18, 0.004))
      const activeCount = active.filter(Boolean).length

      // 连续有声段
      const segs = []
      let start = -1
      for (let i = 0; i < active.length; i++) {
        if (active[i] && start < 0) start = i
        if ((!active[i] || i === active.length - 1) && start >= 0) {
          const end = active[i] ? i : i - 1
          segs.push(((end - start + 1) * hop) / rate)
          start = -1
        }
      }

      const mean = (a) => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0
      const std = (a) => {
        if (a.length < 2) return 0
        const m = mean(a)
        return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / a.length)
      }

      const idx = []
      for (let i = 0; i < active.length; i++) if (active[i]) idx.push(i)
      const idxPitch = idx.map((i) => pitchArr[Math.floor(i / 2)] || 0).filter((v) => v > 0)
      const idxHarm = idx.map((i) => harmArr[Math.floor(i / 2)] || 0)

      return {
        duration: x.length / rate,
        activeRatio: activeCount / active.length,
        rmsMean: mean(rmsArr),
        flatness: mean(flatArr.filter((_, i) => active[i])),
        centroid: mean(centArr.filter((_, i) => active[i])),
        pitchMean: mean(idxPitch),
        pitchStd: std(idxPitch),
        harmonicity: mean(idxHarm),
        segs: segs.filter((d) => d > 0.05),
      }
    }

    /** 给一段「不是说话」的音频起一个她能理解的名字 */
    function describeSound(wavBuf) {
      try {
        const x = wavToFloat(wavBuf)
        if (!x || x.length < 4000) return ''
        const f = analyzePcm(x)
        if (f.activeRatio < 0.08) return '（一段几乎无声的录音）'
        const pitchCV = f.pitchMean > 0 ? f.pitchStd / f.pitchMean : 1
        const avgSeg = f.segs.length ? f.segs.reduce((s, v) => s + v, 0) / f.segs.length : f.duration

        let kind = '说不清的声响'
        // 先判「短促高音」：猫叫这类是 0.3~1.2 秒的断续高音，不能先被「音乐」规则吃掉
        if (f.harmonicity > 0.45 && f.pitchMean > 400 && f.segs.length >= 2 && avgSeg < 1.3) {
          kind = '像猫叫这类的短促高音'
        } else if (f.harmonicity > 0.6 && f.duration > 1.2 && f.segs.length <= 2 && f.flatness < 0.45) {
          kind = '音乐或持续的乐音'
        } else if (f.flatness > 0.5) {
          kind = '环境噪声（风声、摩擦、敲击一类）'
        } else if (f.harmonicity > 0.45) {
          kind = '有音高的声音（可能是乐器或哼唱）'
        }

        const bits = [
          '（不是说话声：' + kind,
          '时长 ' + f.duration.toFixed(1) + ' 秒',
        ]
        if (f.pitchMean > 30) bits.push('主频约 ' + Math.round(f.pitchMean) + 'Hz')
        if (f.segs.length) bits.push('分成 ' + f.segs.length + ' 段，每段约 ' + avgSeg.toFixed(2) + ' 秒')
        if (f.harmonicity) bits.push('谐波度 ' + f.harmonicity.toFixed(2))
        return bits.join('，') + '）'
      } catch (error) {
        log.debug('[voice-lab] 声音分析失败：' + String(error?.message || error))
        return ''
      }
    }

    /** 这个伪会话的 chat 描述：userId 用主人 QQ，记忆才认得「对方」是谁。 */
    function chatOf() {
      const owner = String(api.config?.()?.ownerQQ || '')
      const name = String(api.config?.()?.ownerName || '老爹')
      return { chatId: VOICE_CHAT_ID, kind: 'private', userId: owner || 'owner', nickname: name }
    }

    /** 把这一问一答写进聊天日志（整理器只认 chatlog，不写就永远沉淀不成记忆）。 */
    function logToChatlog(userText, replyText) {
      try {
        const owner = String(api.config?.()?.ownerQQ || '')
        const name = String(api.config?.()?.ownerName || '老爹')
        const dir = join(api.dataDir(), '..', '..', 'chatlog')
        fs.mkdirSync(dir, { recursive: true })
        const d = new Date()
        const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        // chatId 记成真私聊：夜间整理器按 chatId 抽取记忆，这样才会归到老爹名下
        const chatId = owner ? `private:${owner}` : VOICE_CHAT_ID
        const rows = []
        if (userText) rows.push({ t: Date.now(), chatId, who: name, uid: owner || '', text: String(userText) })
        if (replyText) rows.push({ t: Date.now() + 1, chatId, who: 'bot', text: String(replyText) })
        if (!rows.length) return
        fs.appendFileSync(join(dir, day + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      } catch (error) {
        log.debug('[voice-lab] 写聊天日志失败：' + String(error?.message || error))
      }
    }

    /** 把一句话交给她，等她这一轮说完，返回正文（不发 QQ）。 */
    async function ask(text) {
      const hub = api.core?.hub
      if (!hub || typeof hub.pushToSession !== 'function') throw new Error('拿不到聊天中枢 hub')
      if (pending) throw new Error('上一句还没回完')
      const chat = chatOf()
      const owner = chat.userId
      const limit = Math.max(30000, (Number(cfg().timeoutSec) || 150) * 1000)
      const wait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { if (pending && pending.timer === timer) pending = null; reject(new Error('等她的回复超时')) }, limit)
        pending = { resolve, reject, timer }
      })
      try {
        // content 必须是内容块数组（hub.admit() 会做 content.length / content.filter）
        // queryText 给「相关记忆检索」用，不给的话召回就退化成只看当前文案
        await hub.pushToSession(chat, [{ type: 'text', text: String(text) }], owner, { queryText: String(text) })
      } catch (error) {
        if (pending) { clearTimeout(pending.timer); pending = null }
        throw error
      }
      return wait
    }

    /** 合成语音，返回 wav 字节。 */
    async function speak(text) {
      if (cfg().withVoice === false) return null
      try {
        const v = api.use?.('voice')
        if (!v || typeof v.speak !== 'function') return null
        const r = await v.speak(String(text))
        if (!r || !r.file) return null
        return { engine: r.engine, data: fs.readFileSync(r.file) }
      } catch (error) {
        log.warn('[voice-lab] 合成失败：' + String(error?.message || error))
        return null
      }
    }

    /** 把回复里的 <voice>/<sticker:xx>/<reply:n>/图片 标记清成纯文本。
     *  不清的话：小窗会显示 "<voice>…</voice>" 字面量，TTS 还会把 "voice" 念出来。 */
    function cleanReply(raw) {
      const t = String(raw || '').trim()
      try {
        const rp = api.lib?.('chat/reply.js')
        if (rp && typeof rp.parseReply === 'function') {
          const r = rp.parseReply(t)
          const items = r && Array.isArray(r.items) ? r.items : []
          if (items.length) {
            const parts = items.map((it) => {
              if (it.kind === 'text') return it.value
              if (it.kind === 'voice') return it.value          // 语音的实际台词，文字保留
              if (it.kind === 'sticker') return '[' + it.value + ']'
              if (it.kind === 'image') return '[图片]'
              return ''
            }).filter(Boolean)
            if (parts.length) return parts.join('\n')
          }
        }
      } catch { /* 拿不到就回退到正则 */ }
      return t
        .replace(/<voice>([\s\S]*?)<\/voice>/g, '$1')
        .replace(/<\/?sticker[^>]*>/g, '')
        .replace(/<reply:\s*\d+\s*>/g, '')
        .replace(/<poke\s*\/?>/g, '')
        .trim()
    }

    // ---------- 她可以自己挑动作 ----------
    // 素材清单在桌宠包里：{ "吃白饭": "anim-035", ... }（106 个）
    function animManifest() {
      const dirs = [
        join(api.dataDir(), '..', 'pet', 'packs', 'default-manifest.json'),
        join(api.dataDir(), '..', '..', 'pet', 'packs', 'default-manifest.json'),
      ]
      for (const f of dirs) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'))
          const m = new Map()
          for (const [name, id] of Object.entries(j || {})) if (typeof id === 'string' && /^anim-\d+$/i.test(id)) m.set(name, id)
          if (m.size) return m
        } catch { /* 换下一个位置 */ }
      }
      return new Map()
    }

    // 小窗每次 poll 取一条，取完就清空
    let pendingAnim = null
    const animState = { last: '', lastAt: 0, lastBy: '' }

    function setAnim(nameOrId, by) {
      const key = String(nameOrId || '').trim()
      if (!key) return { ok: false, message: '没给动作名' }
      const byName = animManifest()
      let id = byName.get(key) || ''
      let name = key
      if (!id && /^anim-\d+$/i.test(key)) {
        id = key
        for (const [n, i] of byName) if (i === key) { name = n; break }
      }
      if (!id) return { ok: false, message: '没有这个动作：' + key }
      pendingAnim = { id, name, at: Date.now() }
      animState.last = id
      animState.lastAt = Date.now()
      animState.lastBy = by || ''
      return { ok: true, id, name }
    }

    // 给她的工具：自己决定桌面上那只在播什么
    try {
      api.tool(({ chat }) => {
        if (chat && chat.kind === 'system') return []   // 后台任务里不需要动形象
        const names = [...animManifest().keys()]
        const sample = names.slice(0, 60).join('、')
        return [api.defineTool({
          name: 'whale_anim',
          description: '换你桌面上那只小鲸鱼娘当前播放的动作。想让主人看到你在吃白饭、打哈欠、伸懒腰、害羞、跳舞、偷吃零食被抓之类的时候用它。'
            + 'action 直接写中文动作名。素材共 ' + names.length + ' 个，例如：' + sample,
          properties: { action: { type: 'string', description: '中文动作名，比如「吃白饭」「打瞌睡被惊醒」「点击回应-害羞惊讶」' } },
          required: ['action'],
          execute: async ({ action }) => setAnim(action, 'tool'),
        })]
      })
    } catch (error) {
      log.debug('[voice-lab] 注册动作工具失败：' + String(error?.message || error))
    }

    // ---------- 拦截她对这个伪会话的回复 ----------
    try {
      api.on('reply', (text, info) => {
        if (!info || info.chatId !== VOICE_CHAT_ID) return undefined
        const t = cleanReply(text)
        if (t) {
          state.lastReply = t
          state.lastAt = Date.now()
          state.turns += 1
        }
        if (pending) {
          const p = pending
          pending = null
          try { clearTimeout(p.timer) } catch { /* 忽略 */ }
          p.resolve(t)
        }
        return null // 拦下：不发 QQ
      })
    } catch (error) {
      log.debug('[voice-lab] 挂 reply 过滤器失败：' + String(error?.message || error))
    }

    // ---------- 小窗（Electron）----------
    // 复用桌宠已经装好的 Electron，省一份 240MB。
    // pid 存文件：模块热重载会把内存里的 winPid 冲掉，之前就因此泄漏出一个管不到的旧窗口
    // （两个窗口叠在一起、按钮出现重影）。
    let winPid = 0
    const appDir = (() => { try { return api.dataDir('app') } catch { return '' } })()
    const pidFile = (() => { try { return api.dataDir('window.pid') } catch { return '' } })()
    /** Electron 可执行文件：设置 → 环境变量 → 桌宠自带的 → 常见安装位置。 */
    function electronExe() {
      try {
        const custom = String(cfg().electronPath || '').trim()
        if (custom && fs.existsSync(custom)) return custom
      } catch { /* 忽略 */ }
      const envs = ['AURABOT_ELECTRON', 'DSH_ELECTRON', 'ELECTRON_PATH']
      for (const k of envs) {
        const v = String(process.env[k] || '').trim()
        if (v && fs.existsSync(v)) return v
      }
      const guesses = []
      try { guesses.push(join(api.dataDir(), '..', 'pet', 'app', 'node_modules', 'electron', 'dist', 'electron.exe')) } catch { /* 忽略 */ }
      guesses.push('C:\\Program Files\\Electron\\electron.exe')
      for (const g of guesses) { try { if (fs.existsSync(g)) return g } catch { /* 忽略 */ } }
      return ''
    }
    const petToken = () => {
      try { return fs.readFileSync(join(api.dataDir(), '..', 'pet', 'host-token'), 'utf8').trim() } catch { return '' }
    }

    const alive = (pid) => {
      if (!pid) return false
      try { process.kill(pid, 0); return true } catch { return false }
    }
    /** 启动时把上次记下的 pid 捞回来（热重载不丢窗口所有权）。 */
    function loadPid() {
      try {
        const n = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0
        if (n && alive(n)) winPid = n
      } catch { /* 没有就算了 */ }
    }
    function savePid(pid) {
      try { fs.writeFileSync(pidFile, String(pid || 0), 'utf8') } catch { /* 忽略 */ }
    }
    function winAlive() { return alive(winPid) }

    /** 找到当前 DSH 端口（挨个试探 voice-lab/status）。 */
    async function findBase() {
      const seen = new Set()
      const env = /:(\d+)(?:\/|$)/.exec(process.env.DSH_WEB_URL || '')
      const cands = [env && Number(env[1]), 3080, 8583, 11564, 4474].filter((p) => p && !seen.has(p) && seen.add(p))
      for (const p of cands) {
        try {
          const r = await fetch(`http://127.0.0.1:${p}/aurabot/api/ext/voice-lab/status`, { signal: AbortSignal.timeout(2500) })
          if (r.ok) return `http://127.0.0.1:${p}`
        } catch { /* 下一个 */ }
      }
      return ''
    }

    async function startWindow() {
      loadPid() // 热重载后先把上次的窗口认回来
      if (winAlive()) return { ok: true, already: true, pid: winPid, message: '小窗已经在跑了' }
      if (!fs.existsSync(electronExe())) return { ok: false, message: '找不到 Electron：' + (electronExe() || '（未配置）') }
      if (!fs.existsSync(join(appDir, 'main.js'))) return { ok: false, message: '小窗程序缺失：' + appDir }
      const base = await findBase()
      if (!base) return { ok: false, message: '找不到 Aurabot 的本地端口' }
      try {
        const child = spawn(electronExe(), [appDir], {
          cwd: appDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          env: { ...process.env, AURABOT_BASE: base, PET_TOKEN: petToken(), PET_PACK: 'default' },
        })
        child.unref()
        winPid = child.pid || 0
        savePid(winPid)
        log.info('[voice-lab] 小窗已启动 pid ' + winPid)
        return { ok: true, pid: winPid, message: '小窗已启动', base }
      } catch (error) {
        return { ok: false, message: '启动失败：' + String(error?.message || error) }
      }
    }

    function stopWindow() {
      loadPid()
      if (!winAlive()) { savePid(0); return { ok: true, message: '小窗没在跑' } }
      const pid = winPid
      try { process.kill(pid) } catch { /* 忽略 */ }
      winPid = 0
      savePid(0)
      return { ok: true, message: '已关闭小窗（pid ' + pid + '）' }
    }

    // ---------- 接口 ----------
    try {
      api.route('/anim/list', async () => {
        const byName = animManifest()
        return { ok: true, count: byName.size, items: [...byName.entries()].map(([name, id]) => ({ name, id })) }
      })
      api.route('/anim/poll', async () => {
        const p = pendingAnim
        pendingAnim = null
        return { ok: true, anim: p }
      })
      api.route('/anim/set', async (req) => {
        const b = await readJson(req)
        return setAnim(b.name || b.id, 'manual')
      })
      api.route('/window/start', async () => startWindow())
      api.route('/window/stop', async () => stopWindow())
      api.route('/window/status', async () => {
        loadPid() // 热重载后内存里是 0，先把 pid 文件里的窗口认回来，否则会误报「没在跑」
        return {
          ok: true,
          running: winAlive(),
          pid: winPid,
          electron: fs.existsSync(electronExe()),
          app: fs.existsSync(join(appDir, 'main.js')),
          base: await findBase(),
        }
      })
    } catch (error) {
      log.debug('[voice-lab] 挂窗口接口失败：' + String(error?.message || error))
    }

    try {
      api.route('/status', async () => ({
        ok: true,
        ...state,
        chatId: VOICE_CHAT_ID,
        ffmpeg: Boolean(ffmpegCached()),
        pending: Boolean(pending),
        anim: { last: animState.last, at: animState.lastAt, by: animState.lastBy, available: animManifest().size },
      }))

      // 一轮对话：{ audio: base64, ext } 或 { text }
      api.route('/turn', async (req) => {
        if (cfg().enabled === false) return { ok: false, message: '语音对话关着' }
        if (state.busy) return { ok: false, message: '还在处理上一句' }
        state.busy = true
        const t0 = Date.now()
        try {
          const body = await readJson(req)
          let heard = String(body.text || '').trim()
          let audioIn = null
          if (!heard) {
            const b64 = String(body.audio || '')
            if (!b64) return { ok: false, message: '没有音频也没有文字' }
            const ext = String(body.ext || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm'
            const tmp = api.dataDir('voice-in.' + ext)
            const wavTmp = api.dataDir('voice-16k.wav')
            fs.writeFileSync(tmp, Buffer.from(b64, 'base64'))
            const wav = await toWav16k(tmp, wavTmp)
            audioIn = wav.length
            heard = await transcribe(wav)
            try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
            // 转不出文字、或只认出 1~2 个字（多半是音乐/叫声被硬转成乱码）：
            // 听听像什么，能描述就交给她；描述不出来才说没听清
            if (!heard || heard.length <= 2) {
              const desc = describeSound(wav)
              const confident = desc && !desc.includes('说不清的声响') && !desc.includes('几乎无声')
              if (confident) heard = desc
              else if (!heard) return { ok: false, message: '没听清，再说一次？' }
            }
          }
          state.lastUser = heard
          const reply = await ask(heard)
          logToChatlog(heard, reply)   // 写进聊天日志，夜间整理器才会把它变成长期记忆

          // 开关打开时：回复投到 QQ 私聊，不再回给面板
          if (cfg().replyToQQ) {
            const owner = String(api.config?.()?.ownerQQ || '')
            const hub = api.core?.hub
            if (owner && hub && typeof hub.deliver === 'function') {
              try {
                await hub.deliver('private:' + owner, reply, { userText: heard })
                state.lastReply = reply
                state.lastAt = Date.now()
                return { ok: true, heard, reply: '', delivered: 'qq', audioBytes: audioIn, ms: Date.now() - t0 }
              } catch (error) {
                log.warn('[voice-lab] 回复发 QQ 失败，改回面板：' + String(error?.message || error))
              }
            } else {
              log.warn('[voice-lab] replyToQQ 已开，但拿不到主人 QQ 或 hub，改回面板')
            }
          }

          const voice = await speak(reply)
          return {
            ok: true,
            heard,
            reply,
            audioBytes: audioIn,
            voice: voice ? { engine: voice.engine, mime: 'audio/wav', data: voice.data.toString('base64') } : null,
            ms: Date.now() - t0,
          }
        } catch (error) {
          state.errors += 1
          state.lastError = String(error?.message || error)
          log.warn('[voice-lab] 一轮失败：' + state.lastError)
          return { ok: false, message: state.lastError }
        } finally {
          state.busy = false
        }
      })

      /** 只做声音分析，不叫她（调试/验证用）：返回这段音频「像什么」 */
      api.route('/analyze', async (req) => {
        const body = await readJson(req)
        const b64 = String(body.audio || '')
        if (!b64) return { ok: false, message: '没有音频' }
        const ext = String(body.ext || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm'
        const tmp = api.dataDir('probe.' + ext)
        const wavTmp = api.dataDir('probe-16k.wav')
        fs.writeFileSync(tmp, Buffer.from(b64, 'base64'))
        const wav = await toWav16k(tmp, wavTmp)
        try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
        let heard = ''
        try { heard = await transcribe(wav) } catch { /* 识别不可用就跳过 */ }
        const described = describeSound(wav)
        return { ok: true, bytes: wav.length, asr: heard, described }
      })
    } catch (error) {
      log.debug('[voice-lab] 挂路由失败：' + String(error?.message || error))
    }

    /** 读 JSON 请求体（模块 api 没给现成的就自己读）。 */
    async function readJson(req) {
      try {
        const h = api.core?.http
        if (h && typeof h.body === 'function') return await h.body(req).catch(() => ({}))
      } catch { /* 忽略 */ }
      return await new Promise((resolve) => {
        let raw = ''
        try {
          req.on('data', (c) => { raw += c })
          req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
          req.on('error', () => resolve({}))
        } catch { resolve({}) }
      })
    }

    log.debug('[voice-lab] 就绪：' + VOICE_CHAT_ID)
    return { ask, speak, transcribe, status: () => ({ ...state }) }
  },
}
