// Run with node --test tests/narrator.cjs (Node 22.15+).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { registerHooks } = require('node:module')
const { pathToFileURL } = require('node:url')

// The narrator runs in the renderer. Load it in Node with a minimal stub of the browser speech API.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('.') && context.parentURL?.endsWith('.ts') && !path.extname(name)) return next(`${name}.ts`, context)
    return next(name)
  }
})

/** A fake speechSynthesis that records every utterance and lets the test decide when each one ends. */
function fakeSpeech() {
  const store = new Map()
  const state = {
    queue: [],
    cancelled: 0,
    paused: 0,
    resumed: 0,
    speaking: false,
    pending: false,
    /** While true, new utterances never start: this is how a broken engine behaves */
    broken: false,
    voices: [
      { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: true },
      { name: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: false },
      { name: 'Microsoft Kangkang - Chinese (Simplified, PRC)', lang: 'zh-CN', localService: true, default: false },
      { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true, default: false }
    ]
  }
  globalThis.window = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    speechSynthesis: {
      getVoices: () => state.voices,
      speak: (u) => {
        state.queue.push(u)
        if (state.broken) {
          // A broken engine reports an error without ever starting to speak.
          setTimeout(() => u.onerror && u.onerror({ error: 'synthesis-failed' }), 0)
          return
        }
        state.speaking = true
        setTimeout(() => u.onstart && u.onstart(), 0)
      },
      cancel: () => {
        state.cancelled++
        state.speaking = false
        state.pending = false
      },
      pause: () => {
        state.paused++
      },
      resume: () => {
        state.resumed++
      },
      addEventListener: () => {},
      get speaking() {
        return state.speaking
      },
      get pending() {
        return state.pending
      }
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: (fn) => setTimeout(fn, 0)
  }
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text
    }
  }
  return { state, store }
}

const load = () => import(pathToFileURL(path.resolve(__dirname, '..', 'src/renderer/src/lib/narrator.ts')).href)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
/** Signal the end of the most recently spoken utterance, and let the engine queue the next one. */
const finishCurrent = async (speech) => {
  const last = speech.queue[speech.queue.length - 1]
  last.onend && last.onend()
  await wait(200)
}

test('splitting text keeps every character exactly once and records paragraph positions', async () => {
  fakeSpeech()
  const { splitText } = await load()
  const text = '沈知微替人写了九十八封和离书。\n\n没有一封是为自己写的。她靠一支笔打官司。\n“你来了。”\n“我来了。”'
  const { sentences, paragraphs } = splitText(text)
  assert.equal(sentences.map((s) => s.text).join(''), text, 'concatenating the sentences gives back the text')
  let cursor = 0
  for (const s of sentences) {
    assert.equal(s.start, cursor, 'sentences are contiguous')
    assert.equal(s.text, text.slice(s.start, s.end))
    cursor = s.end
  }
  // Four paragraphs: first line, blank line, two lines of prose, and the dialogue lines.
  assert.equal(paragraphs.length, 4, `expected 4 paragraphs, got ${paragraphs.length}`)
  assert.equal(paragraphs.map((p) => text.slice(p.start, p.end)).join(''), text)
  // Every sentence knows its paragraph.
  assert.equal(sentences[0].paragraph, 0)
  assert.equal(sentences[sentences.length - 1].paragraph, 3)
})

test('closing quotes and brackets stay with the sentence they close, including straight quotes', async () => {
  fakeSpeech()
  const { splitText } = await load()
  const text = '他说："我要和离。"\n然后转身。（完）\n"你呢？"'
  const { sentences } = splitText(text)
  // Line breaks form sentences of their own (they keep the text intact); everything else is spoken.
  const spoken = sentences.filter((s) => s.text.trim()).map((s) => s.text)
  assert.deepEqual(
    spoken.map((s) => s.replace(/\n+$/, '')),
    ['他说："我要和离。"', '然后转身。', '（完）', '"你呢？"'],
    'no sentence is just a quote mark'
  )
  assert.ok(!spoken.some((s) => /^[”’」』）)"']+$/.test(s.trim())), 'no spoken sentence consists only of closing marks')
  assert.equal(sentences.map((s) => s.text).join(''), text, 'every character is still kept exactly once')
})

test('splitting an empty or blank text gives no paragraphs and no lost characters', async () => {
  fakeSpeech()
  const { splitText } = await load()
  assert.deepEqual(splitText('').sentences, [])
  assert.deepEqual(splitText('').paragraphs, [])
  const blank = splitText('   \n\n  ')
  assert.equal(blank.sentences.map((s) => s.text).join(''), '   \n\n  ')
})

test('reading goes sentence by sentence, skips blank lines and uses the chosen Chinese voice', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  const sentences = narrator.load('第一句。\n\n\n第二句。')
  narrator.play(sentences, 0, { onSentence: (s) => heard.push(s.text) })
  await wait(20)
  assert.equal(speech.queue.length, 1, 'only one sentence is handed to the engine at a time')
  assert.equal(speech.queue[0].text, '第一句。', 'blank lines are not read')
  assert.match(speech.queue[0].voice.name, /Huihui/, 'the default voice is the Chinese female voice')
  assert.equal(Narrator.hasChineseVoice(), true)

  await finishCurrent(speech)
  assert.ok(speech.queue.some((u) => u.text === '第二句。'), 'reading continues with the next sentence')
})

test('rate, volume, pitch and voice can be changed while reading and apply immediately', async (t) => {
  const { state: speech, store } = fakeSpeech()
  const { Narrator, RATE_STEPS, loadNarratorSettings } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  narrator.play(narrator.load('一。二。'), 0)
  await wait(20)

  narrator.applySettings({ rate: 2, volume: 0.5, pitch: 1.3, voiceName: 'Microsoft Kangkang - Chinese (Simplified, PRC)' })
  await wait(20)
  const last = speech.queue[speech.queue.length - 1]
  assert.equal(last.rate, 2)
  assert.equal(last.volume, 0.5)
  assert.equal(last.pitch, 1.3)
  assert.match(last.voice.name, /Kangkang/)
  assert.equal(last.text, '一。', 'the current sentence is restarted with the new settings')
  assert.ok(RATE_STEPS.includes(2))

  // Settings are remembered, so they survive a restart of the app.
  const saved = loadNarratorSettings()
  assert.equal(saved.rate, 2)
  assert.equal(saved.volume, 0.5)
  assert.equal(saved.voiceName, 'Microsoft Kangkang - Chinese (Simplified, PRC)')
  assert.ok(store.get('xm.narrator.settings'))
})

test('settings are rejected when they are out of range, instead of breaking the voice engine', async () => {
  fakeSpeech()
  const { loadNarratorSettings, saveNarratorSettings } = await load()
  saveNarratorSettings({ rate: 99, volume: 5, pitch: -1, voiceName: 7, autoNext: 'yes' })
  const s = loadNarratorSettings()
  assert.equal(s.rate, 1, 'an unknown rate falls back to the default')
  assert.equal(s.volume, 1, 'an out-of-range volume falls back to the default')
  assert.equal(s.pitch, 1)
  assert.equal(s.voiceName, '')
  assert.equal(s.autoNext, false)
})

test('previous and next sentence, previous and next paragraph, and seeking', async (t) => {
  fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  // Paragraph 0 has two sentences, paragraph 1 has two, paragraph 2 has one.
  narrator.play(narrator.load('甲一。甲二。\n乙一。乙二。\n丙。'), 0)
  await wait(20)
  const currentText = () => narrator.currentIndex
  assert.equal(currentText(), 0)

  narrator.next()
  assert.equal(currentText(), 1, 'next moves to the next sentence')
  narrator.nextParagraph()
  assert.equal(currentText(), 2, 'next paragraph moves to the first sentence of the next paragraph')
  narrator.nextParagraph()
  assert.equal(currentText(), 4)
  narrator.nextParagraph()
  assert.equal(currentText(), 4, 'next paragraph at the end stays on the last sentence')

  narrator.previousParagraph()
  assert.equal(currentText(), 2, 'previous paragraph moves back to the start of the previous paragraph')
  narrator.seek(3)
  assert.equal(currentText(), 3)
  narrator.seek(-5)
  assert.equal(currentText(), 0, 'seeking before the start clamps to the first sentence')
  narrator.seek(99)
  assert.equal(currentText(), 4, 'seeking past the end clamps to the last sentence')
})

test('previous and next work while paused, and the new sentence is read on resume', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  narrator.play(narrator.load('一。二。三。'), 0)
  await wait(20)
  narrator.pause()
  narrator.next()
  assert.equal(narrator.currentStatus, 'paused', 'skipping while paused keeps it paused')
  assert.equal(narrator.currentIndex, 1)
  narrator.resume()
  assert.equal(narrator.currentStatus, 'playing')
})

test('pausing stops the voice at once, continuing re-reads the current sentence, and stop leaves nothing behind', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  const statuses = []
  narrator.play(narrator.load('一。二。三。'), 0, { onStatus: (s) => statuses.push(s), onSentence: (s) => heard.push(s.text) })
  await wait(20)
  const cancelledBefore = speech.cancelled
  narrator.pause()
  assert.equal(narrator.currentStatus, 'paused')
  // The built-in voice keeps talking for a moment after its own pause command, so pausing cancels
  // the sentence instead: the voice falls silent right away.
  assert.ok(speech.cancelled > cancelledBefore, 'pausing cancels the sentence being read')
  assert.equal(speech.paused, 0, 'the engine pause command is not used')
  assert.equal(speech.speaking, false, 'nothing is speaking while paused')
  assert.equal(narrator.currentIndex, 0, 'the position stays on the sentence that was being read')

  narrator.resume()
  assert.equal(narrator.currentStatus, 'playing')
  // The re-read sentence is reported when the engine starts speaking it.
  await wait(20)
  assert.deepEqual(heard, ['一。', '一。'], 'continuing re-reads the sentence from its beginning')

  const cancelledAgain = speech.cancelled
  narrator.pause()
  narrator.stop()
  assert.equal(narrator.currentStatus, 'idle')
  assert.ok(speech.cancelled > cancelledAgain, 'stop cancels any remaining speech')
  assert.equal(speech.speaking, false, 'nothing is left speaking after stop')

  // A late "end" event from an abandoned sentence must not restart reading.
  const queued = speech.queue.length
  for (const u of speech.queue) u.onend && u.onend()
  await wait(250)
  assert.equal(speech.queue.length, queued, 'no new sentence is read after stop')
  void statuses
})

test('reading ends on its own after the last sentence and reports it once', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  let ended = 0
  narrator.play(narrator.load('甲。乙。'), 0, { onChapterEnded: () => ended++ })
  await wait(20)
  await finishCurrent(speech)
  await finishCurrent(speech)
  await wait(150)
  assert.equal(ended, 1)
  assert.equal(narrator.currentStatus, 'idle')
  assert.equal(speech.queue.length, 2, 'no extra sentence is read')
})

test('starting a new reading, or rapidly pressing play, never leaves two readings running', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const first = narrator.load('一。二。')
  narrator.play(first, 0)
  narrator.play(first, 0)
  narrator.play(first, 0)
  await wait(20)
  // Every play() cancels what came before, so only the last start is live.
  const cancelled = speech.cancelled
  assert.ok(cancelled >= 2, 'each restart cancels the previous reading')
  assert.ok(speech.queue.length <= 4, 'the engine is not flooded with utterances')
})

test('every installed Chinese voice is listed with a readable label; other languages are left out', async () => {
  fakeSpeech()
  const { listNarratorVoices } = await load()
  assert.deepEqual(
    listNarratorVoices().map((v) => v.label),
    ['慧慧（女）', '瑶瑶（女）', '康康（男）']
  )
})

test('without a Chinese voice, reading reports the problem instead of staying silent', async (t) => {
  const { state: speech } = fakeSpeech()
  speech.voices = [{ name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true, default: true }]
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  let message = ''
  narrator.play(narrator.load('你好。'), 0, { onError: (m) => (message = m) })
  await wait(50)
  assert.match(message, /没有可用的中文语音/)
  assert.equal(speech.queue.length, 0, 'nothing is spoken')
  assert.equal(narrator.currentStatus, 'idle')
})

test('online speech remains available when Windows has no Chinese voice installed', async () => {
  fakeSpeech()
  const { canStartNarration } = await load()
  assert.equal(canStartNarration(false, false), false)
  assert.equal(canStartNarration(false, true), true)
  assert.equal(canStartNarration(true, false), true)
})

test('a voice that no longer exists falls back to the default voice', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator({ voiceName: 'Microsoft Removed - Chinese (Simplified, PRC)' })
  t.after(() => narrator.stop())
  narrator.play(narrator.load('你好。'), 0)
  await wait(20)
  assert.match(speech.queue[0].voice.name, /Huihui/)
})

test('an engine failure is reported and leaves the narrator idle', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  let message = ''
  speech.broken = true
  narrator.play(narrator.load('一。二。三。四。五。'), 0, { onError: (m) => (message = m) })
  // A broken engine fails every sentence before it starts speaking.
  await wait(500)
  assert.equal(narrator.currentStatus, 'idle', 'reading does not get stuck')
  assert.match(message, /语音引擎/, 'the user is told that the engine failed')
})

test('skipping a sentence while reading cancels the sentence being read, so nothing is read twice', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.play(narrator.load('一。二。三。四。'), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(20)
  assert.equal(heard.length, 1)
  const cancelledBefore = speech.cancelled

  narrator.next()
  await wait(20)
  assert.ok(speech.cancelled > cancelledBefore, 'the sentence being read is cancelled first')
  assert.deepEqual(heard, ['一。', '二。'], 'reading jumps to the next sentence')
  // The cancelled sentence still reports that it "finished": that late event must not skip another sentence.
  speech.queue[0].onend && speech.queue[0].onend()
  await wait(200)
  assert.equal(narrator.currentIndex, 1, 'a late end event from the cancelled sentence is ignored')
  assert.deepEqual(heard, ['一。', '二。'], 'no sentence was skipped or read twice')
})

test('while paused, skipping keeps it paused and reading continues from the new place on resume', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.play(narrator.load('一。二。三。四。'), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(20)
  narrator.pause()
  const cancelledBefore = speech.cancelled

  narrator.seek(2)
  assert.equal(narrator.currentStatus, 'paused', 'seeking while paused keeps it paused')
  assert.ok(speech.cancelled > cancelledBefore, 'the paused sentence is removed from the engine')
  narrator.resume()
  await wait(20)
  assert.deepEqual(heard, ['一。', '三。'], 'reading continues from the new sentence, not the old one')
})

test('changing the speed or voice while reading restarts the current sentence without losing the next one', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.play(narrator.load('一。二。三。'), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(20)
  const cancelledBefore = speech.cancelled

  narrator.applySettings({ rate: 2 })
  await wait(20)
  assert.ok(speech.cancelled > cancelledBefore, 'the sentence read at the old speed is cancelled')
  assert.equal(heard.length, 2)
  assert.equal(heard[1], '一。', 'the current sentence is read again at the new speed')
  // The old-speed sentence reports "finished" late: that must not move reading on to the next sentence.
  speech.queue[0].onend && speech.queue[0].onend()
  await wait(200)
  assert.equal(narrator.currentIndex, 0, 'the late end event of the replaced sentence is ignored')
  assert.equal(speech.queue.length, 2, 'no other sentence was started')
})

test('changing settings while paused applies them when reading continues', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  narrator.play(narrator.load('一。二。'), 0)
  await wait(20)
  narrator.pause()
  const cancelledBefore = speech.cancelled
  narrator.applySettings({ volume: 0.4 })
  assert.ok(speech.cancelled > cancelledBefore, 'the paused sentence, read at the old volume, is removed')
  assert.equal(narrator.currentStatus, 'paused', 'changing settings does not start reading')
  narrator.resume()
  await wait(20)
  const last = speech.queue[speech.queue.length - 1]
  assert.equal(last.volume, 0.4, 'reading continues at the new volume')
  assert.equal(last.text, '一。')
})

test('a single failed sentence is skipped and reading continues', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  let message = ''
  const heard = []
  narrator.play(narrator.load('一。二。三。'), 0, { onError: (m) => (message = m), onSentence: (s) => heard.push(s.text) })
  await wait(20)
  speech.queue[0].onend && speech.queue[0].onend()
  await wait(200)
  // The second sentence fails once; the third must still be read.
  speech.queue[speech.queue.length - 1].onerror({ error: 'synthesis-unavailable' })
  await wait(200)
  assert.ok(speech.queue.some((u) => u.text === '三。'), 'reading skips the failed sentence and continues')
  assert.equal(message, '', 'one failure is not reported as an engine problem')
  assert.equal(narrator.currentStatus, 'playing')
})

/** A stand-in for online speech: records every sentence requested and lets the test end each "recording". */
function fakeOnlineSpeech() {
  fakeSpeech()
  const requested = []
  const players = []
  globalThis.URL.createObjectURL = () => 'blob:fake'
  globalThis.URL.revokeObjectURL = () => {}
  globalThis.Blob = class {
    constructor(parts) {
      this.parts = parts
    }
  }
  globalThis.Audio = class {
    constructor() {
      this.paused = true
      this.ended = false
      this.volume = 1
      this.src = ''
      players.push(this)
    }
    play() {
      this.paused = false
      this.onplaying && this.onplaying()
      return Promise.resolve()
    }
    pause() {
      this.paused = true
    }
  }
  globalThis.atob = (s) => Buffer.from(s, 'base64').toString('binary')
  const synthesize = async (text) => {
    requested.push(text)
    return { audio: Buffer.from('mp3:' + text).toString('base64'), mimeType: 'audio/mpeg' }
  }
  /** Signal that the newest recording finished playing, then let the narrator queue the next one. */
  const finishPlaying = async () => {
    const last = players[players.length - 1]
    last.ended = true
    last.onended && last.onended()
    await wait(200)
  }
  return { requested, players, synthesize, finishPlaying }
}

test('online speech reads sentence by sentence and continues to the next one', async (t) => {
  const net = fakeOnlineSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.useOnlineSpeech(net.synthesize)
  narrator.play(narrator.load('一。二。三。'), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(50)
  assert.deepEqual(net.requested, ['一。'], 'only the current sentence is requested')
  assert.deepEqual(heard, ['一。'], 'the sentence is reported when its recording starts playing')
  await net.finishPlaying()
  assert.deepEqual(net.requested, ['一。', '二。'], 'the next sentence is requested after the first finishes')
  await net.finishPlaying()
  await net.finishPlaying()
  await wait(150)
  assert.equal(narrator.currentStatus, 'idle', 'reading ends after the last sentence')
  assert.deepEqual(heard, ['一。', '二。', '三。'])
})

test('online speech: pause, continue and stop behave like the built-in voice', async (t) => {
  const net = fakeOnlineSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  narrator.useOnlineSpeech(net.synthesize)
  narrator.play(narrator.load('一。二。三。'), 0)
  await wait(50)
  const first = net.players[net.players.length - 1]
  narrator.pause()
  assert.equal(narrator.currentStatus, 'paused')
  assert.equal(first.paused, true, 'the recording is paused')

  narrator.resume()
  assert.equal(narrator.currentStatus, 'playing')
  assert.equal(net.requested.length, 1, 'continuing does not request the same sentence again')
  assert.equal(first.paused, false, 'the paused recording continues')

  await net.finishPlaying()
  assert.equal(net.requested.length, 2, 'reading moves on to the next sentence')
  narrator.stop()
  await wait(200)
  const requestedAfterStop = net.requested.length
  await net.finishPlaying()
  await net.finishPlaying()
  await wait(200)
  assert.equal(net.requested.length, requestedAfterStop, 'nothing else is requested after stop')
  assert.equal(narrator.currentStatus, 'idle')
})

test('online speech: skipping while reading abandons the sentence being played', async (t) => {
  const net = fakeOnlineSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.useOnlineSpeech(net.synthesize)
  narrator.play(narrator.load('一。二。三。'), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(50)
  const abandoned = net.players[net.players.length - 1]
  narrator.next()
  await wait(50)
  assert.deepEqual(heard, ['一。', '二。'], 'reading jumps to the next sentence')
  assert.equal(abandoned.paused, true, 'the recording of the skipped sentence is stopped')
  // The abandoned recording reports "finished" late: that must not move reading on again.
  abandoned.ended = true
  abandoned.onended && abandoned.onended()
  await wait(200)
  assert.deepEqual(net.requested, ['一。', '二。'], 'the abandoned sentence does not trigger another request')
  assert.equal(narrator.currentIndex, 1, 'reading stays on the sentence it was moved to')

  // The sentence we moved to finishes normally and reading continues from there.
  await net.finishPlaying()
  assert.deepEqual(net.requested, ['一。', '二。', '三。'], 'reading continues after the sentence it was moved to')
})

test('online speech: a failed sentence is skipped, and repeated failures stop reading with a message', async (t) => {
  const net = fakeOnlineSpeech()
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  let message = ''
  let calls = 0
  narrator.useOnlineSpeech(async (text) => {
    calls++
    // The second request fails once; reading must carry on with the next sentence.
    if (calls === 2) throw new Error('网络异常')
    return net.synthesize(text)
  })
  narrator.play(narrator.load('一。二。三。'), 0, { onError: (m) => (message = m) })
  await wait(50)
  await net.finishPlaying()
  await wait(50)
  assert.equal(narrator.currentStatus, 'playing', 'one failure does not stop reading')
  assert.equal(message, '')
  assert.equal(narrator.currentIndex, 2, 'the failed sentence is skipped')

  let failures = 0
  narrator.useOnlineSpeech(async () => {
    failures++
    throw new Error('服务不可用')
  })
  narrator.play(narrator.load('甲。乙。丙。丁。'), 0, { onError: (m) => (message = m) })
  await wait(150)
  assert.equal(narrator.currentStatus, 'idle', 'reading stops after repeated failures')
  assert.match(message, /服务不可用|在线语音/)
})

test('switching between the built-in voice and online speech while reading re-reads the current sentence', async (t) => {
  const speech = fakeSpeech().state
  const net = fakeOnlineSpeech()
  // fakeOnlineSpeech() also resets the built-in voice stand-in, so read its state afterwards.
  const builtin = fakeSpeech().state
  const { Narrator } = await load()
  const narrator = new Narrator()
  t.after(() => narrator.stop())
  narrator.play(narrator.load('一。二。'), 0)
  await wait(20)
  assert.equal(builtin.queue.length, 1, 'the built-in voice is used first')

  narrator.useOnlineSpeech(net.synthesize)
  await wait(50)
  assert.deepEqual(net.requested, ['一。'], 'the current sentence is re-read with the online voice')

  narrator.useOnlineSpeech(null)
  await wait(20)
  assert.equal(builtin.queue.length, 2, 'switching back re-reads the sentence with the built-in voice')
  assert.equal(builtin.queue[1].text, '一。')
  void speech
})

test('a long sentence is read in short pieces at the commas, and nothing is lost or repeated', async (t) => {
  const { state: speech } = fakeSpeech()
  const { Narrator, splitForSpeech } = await load()
  const long = '沈知微替人写了九十八封和离书，没有一封是为自己写的，她是被退了三次婚的罪臣之女，靠一支笔在京城替贵女们撕婚书。'
  const pieces = splitForSpeech(long)
  assert.equal(pieces.join(''), long, 'the pieces put together are exactly the original sentence')
  assert.ok(pieces.length >= 3, 'a long sentence is split into several pieces')
  assert.ok(pieces.every((p) => p.length < long.length), 'each piece is shorter than the whole sentence')
  assert.deepEqual(splitForSpeech('短句。'), ['短句。'], 'a short sentence is read whole')

  const narrator = new Narrator()
  t.after(() => narrator.stop())
  const heard = []
  narrator.play(narrator.load(long), 0, { onSentence: (s) => heard.push(s.text) })
  await wait(20)
  assert.deepEqual(heard, [long], 'the sentence is reported once, when its first piece starts')
  const texts = []
  // Let every piece finish; the engine is asked for the next piece each time.
  for (let i = 0; i < 10; i++) {
    const last = speech.queue[speech.queue.length - 1]
    if (!last || texts.includes(last)) break
    texts.push(last)
    last.onend && last.onend()
    await wait(20)
  }
  assert.equal(texts.map((u) => u.text).join(''), long, 'every piece is handed to the engine, in order, exactly once')
})

test.after(() => {
  hooks.deregister()
  delete globalThis.window
  delete globalThis.SpeechSynthesisUtterance
  delete globalThis.Audio
  delete globalThis.Blob
})
