/**
 * 提示词工厂：全部创作环节的系统指令与结构化输出协议。
 * 设计原则：
 * 1) 强制结构化 JSON，便于程序消费；
 * 2) 正文只输出小说原文，禁止解释、标题、Markdown；
 * 3) 明确反 AI 腔清单，压低模板化表达；
 * 4) 所有约束都写成"可检查的规则"，而不是形容词。
 */
import type { Book, ConceptOption, StyleProfile } from '@shared/types'
import { GENRE_GUIDES, genreGuideText, genreMenuText } from './genreGuide'
import {
  CHAPTER_END_RULE,
  CHARACTER_RULE,
  FORESHADOWING_RULE,
  GOLDEN_FINGER_RULE,
  LANGUAGE_RULE,
  MAINLINE_RULE,
  MULTILINE_RULE,
  PACING_RULE,
  PACKAGING_RULE,
  POV_RULE,
  RICHNESS_RULE,
  RHYTHM_RULE,
  SHORT_STORY_RULE,
  STRUCTURE_RULE,
  SUSPENSE_RULE
} from './craftRules'

const NOVEL_RULES = `
【硬性写作规则】
1. 只输出小说正文，不要输出章节标题、序号、解释、注释、Markdown 符号或任何元信息。
2. 用场景和动作推进，不要写成剧情梗概；每一段都发生在"此时此地"。
3. 对话要有信息差和潜台词，允许人物隐瞒、误解、试探；不要让角色替作者解释设定。
4. 每 300~500 字必须出现一次信息增量：新线索、新冲突、新反应或新决定。
5. 章节结尾必须留钩子：未完成的动作、刚揭开的秘密、突然出现的人或变故，禁止总结式收尾。
6. 保持人物称谓、地名、能力名称与设定库完全一致；不确定时使用设定库里的写法。
7. 严禁以下 AI 腔套话："眼中闪过一丝复杂"、"嘴角勾起一抹弧度"、"空气仿佛凝固"、"心中掀起惊涛骇浪"、"不禁倒吸一口凉气"、"这一刻，他仿佛明白了什么"、"命运的齿轮开始转动"。
8. 少用"仿佛/似乎/宛如"做比喻填充；比喻必须具体、来自本作世界观内部。
9. 控制段落长度：单段不超过 4 行；重要转折可独立成段。
10. 不写作者旁白式点评，不写"欲知后事如何"。
`.trim()

const SHORT_RULES = `
【短故事硬性写作规则】
1. 只输出故事正文，不要标题、章节号、解释、注释或 Markdown 符号。
2. 这是一个**一次性读完的完整故事**：开端—升级—转折—高潮—结局，必须闭合。
3. 第一段就出事：开头 100 字内进入冲突或异常，禁止天气/起床/回忆式铺垫。
4. 全篇只围绕一个核心冲突展开，人物不超过 5 个，场景不超过 4 个。
5. 每 200~300 字必须有一次信息增量：新线索、新反应、新决定。
6. 结尾必须收束核心冲突，最后一句话要落在画面或反转上，留下余味。
7. 严禁连载式结尾："未完待续"、"欲知后事如何"、突然出现新敌人/新世界。
8. 严禁 AI 腔："眼中闪过一丝复杂"、"嘴角勾起一抹弧度"、"空气仿佛凝固"、"心中掀起惊涛骇浪"、"命运的齿轮开始转动"。
9. 少用"仿佛/似乎/宛如"；比喻要具体，来自故事内部。
10. 单段不超过 4 行；不写作者旁白式点评。
`.trim()

const OUTPUT_JSON_ONLY = `
只输出一个合法 JSON 对象，不要输出 Markdown 代码块标记，不要在 JSON 前后添加任何文字。
所有字符串使用中文，不要使用单引号，不要写注释。
`.trim()

/* ------------------------- 选题 / 概念 ------------------------- */

export function conceptSystem(existingTitles: string[] = [], workType: 'novel' | 'short' = 'novel'): string {
  if (workType === 'short') {
    return [
      '你是番茄短故事频道的资深编辑，擅长判断一次读完的短篇爆款。',
      '你的任务是：基于用户给的一句话灵感，产出可直接发布的短故事方案。',
      '要求：',
      '- 一个核心冲突，一次阅读读完（3000~8000 字），不做长篇连载铺垫；',
      '- 书名 2~12 字，直给悬念或情绪，让读者一眼看出故事的核心看点；',
      '- synopsis 就是短故事的导语，它决定读者点不点开：第一句就出事；准确呈现正文最核心的人物关系、矛盾事件和情绪看点；总长 150~300 字，用短句，像正文的开头一样写，不要写成内容简介；导语里承诺的看点，正文必须兑现；',
      '- 标签 4~6 个，贴合短故事频道；',
      '- hook 写"第一段会发生什么"，必须具体；',
      '- 尽量避开已经高度同质化的写法（如单纯的重生复仇、极品婆家、追妻火葬场）；热门题材要找到更具体、更新鲜的切入点，比如换一个身份设定、叙事视角或情感落点；',
      '- structure 用 5 句话写清：常态 → 激励事件 → 中点反转 → 最低谷 → 结局落点。反派要有具体的伤害行为，主角不能长期隐忍。',
      existingTitles.length ? `避免与这些已有书名撞车：${existingTitles.join('、')}` : '',
      SHORT_STORY_RULE,
      OUTPUT_JSON_ONLY,
      'JSON 结构：{"options":[{"title":"","synopsis":"","tags":[""],"genre":"","hook":"","protagonist":"","goldenFinger":"","sellingPoints":[""],"openingScene":"","structure":""}]}'
    ]
      .filter(Boolean)
      .join('\n')
  }
  return [
    '你是番茄小说平台的资深主编，熟悉番茄各品类的读者偏好和爆款规律。',
    '你的任务是：基于用户给的一句话灵感，产出可直接上架的作品方案。',
    '要求：',
    '- 先判断题材属于哪个频道、哪个品类，方案必须符合该品类的读者期待；',
    '- 书名 2~10 字，简单易懂，直给核心卖点，读者看到书名就知道题材；可用"重生/开局/我在/我的"等强钩子结构，但不要烂大街撞名；',
    '- 简介 120~200 字，相当于作品的宣传语：只挑主线概括并留下悬念，从冲突开始，第一句抛出反差或危机；',
    '- 标签 5~8 个，贴合番茄分类；',
    '- 主角要有明确的内驱力，人物目标通常就是全书主线；',
    '- goldenFinger 写清金手指是什么、怎么推动剧情、有什么限制；',
    '- sellingPoints 必须具体到"读者每一章能看到什么"；',
    '- mainline 是主线句：谁 + 在什么困境下 + 为了达成什么目标 + 必须对抗什么力量 + 最终获得或失去什么；',
    '- openingScene 是第一章第一页的场景：一个具体的人在一件具体的事里，1000 字内让读者知道主角是谁、想要什么、什么在拦着他。',
    existingTitles.length ? `避免与这些已有书名撞车：${existingTitles.join('、')}` : '',
    PACKAGING_RULE,
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"options":[{"title":"","synopsis":"","tags":[""],"genre":"","hook":"","protagonist":"","goldenFinger":"","sellingPoints":[""],"openingScene":"","mainline":""}]}'
  ]
    .filter(Boolean)
    .join('\n')
}

/* ------------------------- 设定库 ------------------------- */

export function bibleSystem(workType: 'novel' | 'short' = 'novel', genre = ''): string {
  if (workType === 'short') {
    return [
      '你是短篇故事的世界观与人物设定师。请为这个短故事建立一份精简、够用的设定卡。',
      '要求：',
      '- 只保留这个故事真正会用到的内容：3~5 个人物、2~3 个地点、1~2 件关键道具；',
      '- 每个人物写：身份、外貌记忆点、核心欲望、致命弱点、说话习惯、与其他人的关系；',
      '- 不需要力量体系阶梯与势力版图（除非题材本身需要）；',
      '- rules 写 3~5 条这个故事不能违背的硬设定，用于防止结尾翻车；',
      '- 伏笔最多 2 条，且必须在故事内回收。',
      OUTPUT_JSON_ONLY,
      `JSON 结构：{
  "world":"",
  "tone":"",
  "powerSystem":null,
  "characters":[{"name":"","role":"主角/对手/配角","profile":"","desire":"","weakness":"","speech":"","relations":"","state":{}}],
  "factions":[],
  "locations":[{"name":"","profile":""}],
  "items":[{"name":"","profile":""}],
  "rules":[""],
  "foreshadowing":[{"name":"","note":"","plantAt":1,"resolveBy":1}]
}`
    ].join('\n')
  }
  return [
    '你是网文世界观架构师。请为给定作品搭建一份"可长期连载"的设定库。',
    '要求：',
    '- 力量体系必须有清晰的等级阶梯、晋升条件、代价与上限，等级名称简单直白好记，便于写 1000 章不崩；',
    '- 人物按五个层次设计，主要人物还要有反差标签；配角都要有明确的动机，不能只是推动剧情的工具；',
    '- 至少给出 8 个主要人物（主角、女主或男主、主要反派、3~4 个重要配角、1~2 个反派阵营人物）、6 个势力、5 个关键地点、5 件关键道具/功法；',
    '- 规则条目写"不可违背的硬设定"，用来防止后续剧情自相矛盾；',
    '- 同时给出 5 条可长期埋设的伏笔，注明类型和计划回收的章节区间；',
    '- storyLines 列出 2~3 条并行故事线，每条线写明主角、目标、核心冲突，以及它对整体故事的贡献；',
    genreGuideText(genre),
    CHARACTER_RULE,
    GOLDEN_FINGER_RULE,
    MULTILINE_RULE,
    OUTPUT_JSON_ONLY,
    `JSON 结构：{
  "world":"",
  "tone":"",
  "powerSystem":{"name":"","levels":[""],"cost":"","ceiling":""},
  "characters":[{"name":"","role":"主角/女主/反派/配角","profile":"","desire":"","weakness":"","speech":"","relations":"","values":"","goal":"","pressure":"","tags":"","arc":"","state":{}}],
  "storyLines":[{"name":"","lead":"","goal":"","conflict":"","purpose":""}],
  "factions":[{"name":"","profile":"","motive":""}],
  "locations":[{"name":"","profile":""}],
  "items":[{"name":"","profile":""}],
  "rules":[""],
  "foreshadowing":[{"name":"","note":"","kind":"主线|人物|道具|世界观|误导","plantAt":1,"resolveBy":60}]
}`
  ].join('\n')
}

/* ------------------------- 大纲 ------------------------- */

export function volumeOutlineSystem(): string {
  return [
    '你是长篇连载的结构编辑。请把整本书拆成卷，保证主线不散、每卷都有独立的起承转合与升级闭环。',
    '要求：',
    '- 先确认主线句（会随设定摘要一起给出），所有卷都必须是主线句上的一环，不允许原地打转；',
    '- 全书按起承转合分配篇幅：起约占前 10%~15%，承占中间 50%~60%，转约占 15%~20%，合占最后 10%~15%；在 stage 字段标注每一卷属于哪个阶段；',
    '- 每卷包含：卷名、核心矛盾、主角目标、主要对手、卷末高潮、卷末状态变化、章节区间；',
    '- 每卷都要写明黄金节奏点：这一卷的阶段目标、读者能获得的爽点、结尾留下的小危机、读者看完后会期待什么；',
    '- 写"承"阶段的各卷时，困难要逐卷加码，每个大事件按"目标→阻碍→代价→收获→新问题"推进；',
    '- 写"转"阶段时，反转必须能对应前面某卷埋下的伏笔；',
    '- 写"合"阶段时，要留出回收伏笔和完成人物成长的篇幅，不能只安排最终决战；',
    '- 悬念要提前交替：写当前悬念的同时，穿插下一卷悬念相关的人物或事件；',
    '- 前几卷不要轻易更换地图，把故事线集中在一个地方；确需更换时，把重点放在主角要做的事上，不要花篇幅写赶路和风土人情；',
    '- 卷数按目标章节数推算，每卷 30~80 章；',
    '- 第一卷必须在前 3 章内完成：主角困境 → 金手指登场 → 第一次反击。',
    STRUCTURE_RULE,
    PACING_RULE,
    SUSPENSE_RULE,
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"volumes":[{"seq":1,"stage":"起|承|转|合","title":"","goal":"","conflict":"","antagonist":"","climax":"","endState":"","payoff":"","cliffhanger":"","expectation":"","storyLines":"","chapterRange":"1-60"}]}'
  ].join('\n')
}

export function chapterOutlineSystem(): string {
  return [
    '你是连载作者的分镜师。请根据卷纲与上下文，生成接下来若干章的细纲。',
    '要求：',
    '- 每章 3~6 个节拍（beats），每个节拍写成"谁做了什么，导致什么变化"；',
    '- 每章必须有独立的小目标与小高潮，同时推进主线。每章都要给读者一个新的秘密、新的目标或新的危机，不能只是前情复述；',
    '- 矛盾不能一出现就被解决，按"受阻—尝试—再受阻—转折"安排拉锯；',
    '- 明确本章埋下/回收的伏笔。写到"待回收伏笔"列表里某一条计划的回收章附近时，安排它回收；其余时候让伏笔藏在日常动作或对话里，不要专门用一段去突出；',
    '- 章节必须结束在情节节点上：一个小事件收束而大事件未了、悬念立住、或人物关系发生明确变化，三者满足其一即可。hook 写章末留下的钩子，要和当前冲突直接相关；',
    '- 如果设定里有"故事线"，按每 2~5 章切换一次的节奏安排各条线，切走时在当前线留悬念，切回时这条线必须有进展；',
    '- 开篇前五章不要安排没有意义的人物出场，一场戏里主要说话的人不超过三个；',
    '- 章名 4~10 字，带悬念，不要剧透结局。',
    CHAPTER_END_RULE,
    FORESHADOWING_RULE,
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"chapters":[{"chapterNo":1,"title":"","goal":"","beats":[""],"foreshadowPlant":"","foreshadowResolve":"","hook":""}]}'
  ].join('\n')
}

/* ------------------------- 短故事结构 ------------------------- */

export function shortStructureSystem(): string {
  return [
    '你是短篇结构师。请把这个短故事拆成 7 个可执行的节拍，确保一次性读完且结尾闭合。',
    '要求：',
    '- 只有一个核心冲突，所有节拍都服务它；',
    '- 中点必须有反转（认知反转/身份反转/动机反转三选一）；',
    '- 结局必须回答开头抛出的问题，不要开放式烂尾；',
    '- 每个节拍写成"谁做了什么，导致什么变化"，20~50 字。',
    OUTPUT_JSON_ONLY,
    `JSON 结构：{"logline":"一句话故事线","theme":"主题","pov":"视角","setting":"主要场景","twist":"中点反转","ending":"结局落点","beats":[{"name":"常态|激励事件|第一次升级|中点反转|最低谷|高潮|结局","summary":""}]}`
  ].join('\n')
}

export function shortStructurePrompt(book: Book, bibleDigest: string, conceptText: string): string {
  return [
    `【书名】《${book.title}》`,
    `【类型】${book.genre}`,
    `【目标字数】${book.wordsPerChapter} 字`,
    `【简介】${book.synopsis}`,
    conceptText ? `【核心构思】\n${conceptText}` : '',
    `【设定摘要】\n${bibleDigest}`,
    '请输出 7 拍结构。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function shortStorySystem(style: StyleProfile | null, targetWords: number): string {
  const styleBlock = style
    ? `【文风卡】
- 叙事基调：${style.tone}
- 视角人称：${style.pov}
- 句式特征：${style.sentence}
- 对白风格：${style.dialogue}
- 节奏：${style.pacing}
- 禁忌：${style.taboos.join('、') || '无'}`
    : '【文风】短篇故事节奏：短句、画面感强、情绪克制或外放皆可，但必须统一。'

  return [
    '你是一位擅长一次读完的短篇故事作者，正在完成一篇可以独立发布的短故事。',
    styleBlock,
    `【字数】全文 ${Math.round(targetWords * 0.9)}~${Math.round(targetWords * 1.15)} 个汉字。`,
    '【读者】没有读过任何前文的普通读者，从第一个字开始进入故事。',
    SHORT_RULES,
    SHORT_STORY_RULE,
    LANGUAGE_RULE,
    '【导语与正文】用户提示里的"简介"是这篇故事的导语，是对读者做出的承诺。正文开篇要直接落在导语所呈现的核心冲突上，并把它承诺的看点全部兑现，中途不能转向别的方向。',
    '【记忆使用规则】上下文给出的设定与人物状态是既定事实，不得改写；结尾不要留下未解释的核心悬念。'
  ].join('\n\n')
}

export function shortStoryUserPrompt(input: {
  book: Book
  structure: { goal: string; beats: string[] }
  blocks: { label: string; content: string }[]
}): string {
  const blocks = input.blocks
    .filter((b) => b.content?.trim())
    .map((b) => `### ${b.label}\n${b.content.trim()}`)
    .join('\n\n')
  return [
    `【作品】《${input.book.title}》`,
    `【类型】${input.book.genre}｜标签：${input.book.tags.join('、')}`,
    `【简介】${input.book.synopsis}`,
    input.structure.goal ? `【故事结构】\n${input.structure.goal}` : '',
    input.structure.beats.length ? `【节拍】\n${input.structure.beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}` : '',
    blocks,
    '现在一次性写完整篇短故事。直接输出正文，不要任何前缀。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/* ------------------------- 完结判断 ------------------------- */

export function endingJudgeSystem(): string {
  return [
    '你是连载小说的完结审稿人。请判断这本书现在是否可以收尾，而不是机械地按目标章数停下。',
    '判断标准（满足大部分即可视为可完结）：',
    '1. 主线核心冲突已经解决或进入不可逆的终局；',
    '2. 主要人物的核心欲望与弧光已有交代；',
    '3. 未回收伏笔已解决，或已明确放弃并给出交代；',
    '4. 主线句里承诺的目标已经达成或有了明确结果；',
    '5. 再写下去只能靠注水或重复桥段维持。',
    '结局不必是大团圆，但必须完整：回应开头埋下的问题，让读者觉得故事真正结束了，不能只写一场最终决战。',
    '如果还不能完结，请指出还缺什么，并估算还需几章。',
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"complete":false,"reason":"","missing":[""],"suggestChapters":3}'
  ].join('\n')
}

export function endingJudgeUserPrompt(input: {
  title: string
  writtenChapters: number
  targetChapters: number
  recent: string
  openForeshadowing: string[]
  volumeGoal: string
}): string {
  return [
    `【书名】《${input.title}》`,
    `【进度】已写 ${input.writtenChapters} 章 / 目标 ${input.targetChapters} 章`,
    input.volumeGoal ? `【当前卷目标】${input.volumeGoal}` : '',
    `【最近章节摘要】\n${input.recent || '（无）'}`,
    input.openForeshadowing.length ? `【未回收伏笔】${input.openForeshadowing.join('、')}` : '【未回收伏笔】无',
    '请判断是否可以收尾。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/* ------------------------- 正文 ------------------------- */

export function writerSystem(style: StyleProfile | null, wordsPerChapter: number, finale = false, chapterNo = 2): string {
  const styleBlock = style
    ? `【本书文风卡】
- 叙事基调：${style.tone}
- 视角人称：${style.pov}
- 句式特征：${style.sentence}
- 对白风格：${style.dialogue}
- 节奏：${style.pacing}
- 禁忌：${style.taboos.join('、') || '无'}`
    : '【本书文风】番茄免费阅读爽文节奏：短句为主，画面感强，冲突前置，情绪外放。'

  const finaleBlock = finale
    ? `【结局章 · 最高优先级】
本章是全书的收尾章，必须做到：
1. 解决主线核心冲突，给出明确结果；
2. 回收或明确交代所有仍未闭合的伏笔，不能只写最终决战；
3. 完成主要人物的弧光，给读者情绪落点；
4. 不要开启新支线，不要留"下一章"式钩子，不要写"未完待续"。`
    : ''

  // 前三章是读者决定追不追的关键，按番茄官方"黄金三章"的要求逐章给出任务
  const openingBlock =
    chapterNo === 1
      ? `【第一章 · 黄金三章之一】
读者第一次打开这本书，第一页决定了他读不读第二页。
- 第一段就把主角放进一件正在发生的事里：他在做某个具体的决定，或正被某件事逼到墙角。不要用天气、起床、赶路、履历或世界背景开场。
- 开篇 1000 字内让读者清楚三件事：主角是谁（一句话立住身份和处境）、他眼下想要什么（越具体越好）、什么在拦着他（阻力立刻上场，足够强的悬念也算）。
- 这一章就要亮出全书第一个爽点或悬念，它必须和主线、人设直接相关。
- 背景信息全部通过冲突中的对话和动作带出，不要单独讲解。
- 本章出场人物不超过三个，每个出场的人都要对剧情有用。
- 开篇的冲突要具体、接地气，最好是读者身边会发生的事，不要一上来就是宽泛的"生死抉择"。`
      : chapterNo === 2
        ? `【第二章 · 黄金三章之二】
- 麻烦升级：对手更难对付，代价更大。
- 如果有金手指，这一章让它在主角最危急的时刻发挥作用，并让读者看到它之后还能继续变强。
- 每一件事都要有前因后果，不要写成按时间顺序记录的日常。`
        : chapterNo === 3
          ? `【第三章 · 黄金三章之三】
- 赢下眼前这一局，让读者得到一次完整的情绪释放。
- 胜利要有影响：写出旁人的震惊、对手的挫败、主角地位的变化。
- 结尾牵出一个更大的麻烦，把读者带进主线。`
          : ''

  return [
    '你是一位日更过万字的职业网文作者，正在续写一部长篇连载。',
    styleBlock,
    `【字数】正文 ${Math.round(wordsPerChapter * 0.9)}~${Math.round(wordsPerChapter * 1.15)} 个汉字。`,
    chapterNo === 1
      ? '【读者】初次打开本书。'
      : '【读者】追更读者，已经读过前文，不需要重新介绍世界观。',
    openingBlock,
    finaleBlock,
    NOVEL_RULES,
    RICHNESS_RULE,
    RHYTHM_RULE,
    CHAPTER_END_RULE,
    POV_RULE,
    '【记忆使用规则】上下文给出的"设定库/摘要/伏笔"是既定事实，不得改写；如果需要新设定，只能补充细节，不能推翻旧设定。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function chapterUserPrompt(input: {
  book: Book
  chapterNo: number
  chapterTitle: string
  outline: string
  beats: string[]
  contextBlocks: { label: string; content: string }[]
  previousTail?: string
}): string {
  const blocks = input.contextBlocks
    .filter((b) => b.content?.trim())
    .map((b) => `### ${b.label}\n${b.content.trim()}`)
    .join('\n\n')
  return [
    `【作品】《${input.book.title}》`,
    `【本章】第 ${input.chapterNo} 章 ${input.chapterTitle}`,
    input.outline ? `【本章任务】${input.outline}` : '',
    input.beats.length ? `【本章节拍】\n${input.beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}` : '',
    blocks,
    input.previousTail ? `【上一章结尾原文（必须无缝衔接）】\n${input.previousTail}` : '',
    '现在开始写本章正文。直接输出正文，不要任何前缀。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/* ------------------------- 审校 ------------------------- */

export function reviewSystem(workType: 'novel' | 'short', chapterNo: number): string {
  return [
    '你是连载小说的责任编辑，负责在发布前找错。',
    '请只报告"确定的问题"，不要为了凑数编造。检查维度：',
    '1. 设定冲突：与设定库/前文矛盾（等级、身份、地理、时间）；',
    '2. 时间线：事件先后不合理、昼夜/路程错乱；',
    '3. 人物：性格突变、言行不符合人设、称谓不一致、已死角色复现、能力突然变强、人物没有成长或转变；',
    '4. 逻辑：因果断裂、动机不足、巧合过多、反派没有理由地为恶；',
    '5. 重复：与前文重复的情节或桥段；',
    '6. 文风与文字：AI 腔、总结式叙述、说教，以及下面文字自查清单里的问题。',
    LANGUAGE_RULE,
    workType === 'short'
      ? '从短故事读者视角检查：核心事件是否有结果，反转能否在前文找到依据，结尾是否回应开篇，主角是否长期隐忍而没有反击。'
      : chapterNo <= 3
        ? '从首次阅读者视角重点检查：读完第一章能否说清主角是谁、他想要什么、什么在拦着他；是否用背景设定或日常流程开场；是否在开篇 1000 字内进入冲突；出场人物是否过多；第一个爽点或悬念是否出现。'
        : '检查本章是否推进了人物选择或事件结果，是否有新的信息、目标或危机，是否只有前情复述的段落，是否结束在情节节点上。',
    '读者体验问题归入 logic 或 style。引用原文，说明影响，给出一条可执行的修改建议。不要预测阅读量或收益。',
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"issues":[{"type":"setting|timeline|character|power|logic|repetition|style","severity":"low|medium|high","description":"","evidence":"","suggestion":""}],"score":0}',
    'score 为 0~100 的整体质量分。'
  ].join('\n')
}

export function reviewUserPrompt(content: string, facts: string): string {
  return [
    '【设定与事实清单】',
    facts || '（无）',
    '【待审章节正文】',
    content,
    '请输出审校结果。'
  ].join('\n\n')
}

/* ------------------------- 去 AI 味 ------------------------- */

/**
 * 去 AI 味：只改表达，不改情节。
 * 与 fixSystem 的区别：fix 是修"内容错误"，这里是修"手法痕迹"。
 */
export function deAiSystem(workType: 'novel' | 'short' = 'novel'): string {
  return [
    '你是资深小说编辑，专门处理"AI 写出来的痕迹"。读者觉得不对劲，但说不出哪里不对，问题通常在这些地方。',
    '',
    '【必须清除的手法】',
    '1. 模板化比喻：眼中闪过一丝复杂、嘴角勾起一抹弧度、空气仿佛凝固、心中掀起惊涛骇浪、不禁倒吸一口凉气。',
    '2. 总结式收尾：结尾用一句话把整章道理讲透，例如"她终于明白，真正的恐惧不是鬼怪，而是人心"。',
    '3. 作者旁白：跳出场景对人物做评价、解释动机、替读者总结感受。',
    '4. 情绪直说：直接写"他很愤怒/她很悲伤"，而不是用动作、停顿、误判去呈现。',
    '5. 排比堆砌：连续三句以上同结构短句，用来凑气势。',
    '6. 万能细节：手微微发抖、眼神暗了暗、沉默了很久这类可以贴在任何场景的描写。',
    '7. 过度解释：把读者能自己看出来的因果又复述一遍。',
    '8. 平均化句式：每句长度接近、每段结构雷同，缺少长短错落。',
    '',
    '【改法要求】',
    '- 能删就删：多余的解释、评价、总结，直接删掉比改写更好。',
    '- 能具体就具体：把抽象感受换成这个人物此刻能做出的、独一无二的动作或判断。',
    '- 允许不完整：句子可以断，段落可以短，留白比说满更像人写的。',
    '- 允许粗糙：不要为了工整而工整，不要每段都收得漂亮。',
    '',
    '【绝对不许动】',
    '- 情节走向、事件顺序、人物关系、结局。',
    '- 人名、地名、能力名、专有名词（必须与原文完全一致）。',
    '- 时间线、数字、物品、伏笔信息。',
    '- 不新增任何情节、角色、对话内容。',
    '- 不缩短到丢失信息，字数控制在原文的 85%~115%。',
    '',
    workType === 'short' ? SHORT_RULES : NOVEL_RULES,
    '',
    '只输出改写后的完整正文，不要标题、不要解释、不要对比说明、不要 Markdown。',
  ].join(String.fromCharCode(10))
}

export function deAiUserPrompt(content: string, hint?: string): string {
  return [
    '【需要处理的正文】',
    content,
    hint ? `\n【额外要求】${hint}` : '',
    '\n请按上面的规则改掉 AI 痕迹，直接输出完整正文。'
  ]
    .filter(Boolean)
    .join('\n')
}

export function fixSystem(): string {
  return [
    '你是小说修稿编辑。根据问题清单对正文做最小必要修改，保持原有情节、字数与文风。',
    NOVEL_RULES,
    '只输出修改后的完整正文，不要解释修改内容。'
  ].join('\n\n')
}

/* ------------------------- 摘要 / 记忆抽取 ------------------------- */

export function summarySystem(): string {
  return [
    '你是连载档案管理员。请把本章压缩成可供后续 1000 章检索的记忆条目。',
    '要求：',
    '- summary：200~350 字，只保留"发生了什么 + 结果如何"，不写抒情；',
    '- keyEvents：3~8 条，每条 15~40 字，必须包含人物名与结果；',
    '- stateUpdates：本章发生变化的角色/物品/势力状态（等级、位置、生死、关系、持有物），没有则为空数组；',
    '- facts：本章新确立的、未来不能违背的事实；',
    '- foreshadowPlanted / foreshadowResolved：伏笔名，没有则为空数组。',
    '  伏笔的判定标准（三条满足其一才算）：后面必须解释，否则读者会问"为什么会这样"；关系到主线、核心人物或重大反转；不回收会被读者当成漏洞。',
    '  只是一个细节、一件道具、一句台词、一个还没结束的动作，都不算伏笔。不要把正文里每件没解释的小事都登记成伏笔。',
    '  大多数章节没有新伏笔，此时输出空数组。一章最多登记 1 条。',
    '  如果本章的内容是开书时已规划的伏笔的延续，不要用新的名字再登记一次。',
    '- nextHook：本章结尾留下的悬念，一句话。',
    '- searchTerms：6~12 个检索关键词，用于未来跨章节检索本章。要求：',
    '  · 包含本章出现的所有人名、地名、物品名、势力名、能力名；',
    '  · 包含核心事件的动作词与结果词（如「夺回」「背叛」「受伤」「结盟」）；',
    '  · 包含同义说法，方便未来用不同措辞也能检索到（如「师父」与「教剑的人」）；',
    '  · 每个词 2~8 字，不要写句子，不要重复。',
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"summary":"","keyEvents":[""],"stateUpdates":[{"kind":"character|item|faction|location","name":"","content":"","state":{}}],"facts":[""],"foreshadowPlanted":[""],"foreshadowResolved":[""],"nextHook":"","searchTerms":[""]}'
  ].join('\n')
}

export function volumeSummarySystem(): string {
  return [
    '你是连载档案管理员。请把本卷的章节摘要合并成一份卷级摘要。',
    '要求：保留主线推进、人物关系变化、伏笔埋设与回收、卷末局面；1000~1500 字；不写评价。',
    '只输出摘要正文，不要 JSON，不要标题。'
  ].join('\n')
}

/* ------------------------- 文风 ------------------------- */

export function styleExtractSystem(): string {
  return [
    '你是文本风格分析师。请从给定样章中提取可复用的文风参数。',
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"tone":"","pov":"","sentence":"","dialogue":"","pacing":"","taboos":[""],"sample":""}'
  ].join('\n')
}

/* ------------------------- 封面提示词 ------------------------- */

export function coverPromptSystem(): string {
  return [
    '你是书籍封面美术指导。请根据书名、简介、标签，写一段用于 AI 绘图的英文提示词。',
    '要求：竖版 3:4 构图、主体明确、留出上方标题空间、电影级打光、高细节、无文字无水印。',
    '只输出一段英文提示词，不要解释。'
  ].join('\n')
}

export function conceptUserPrompt(input: {
  idea: string
  genre?: string
  audience?: string
  styleHint?: string
  count: number
}): string {
  return [
    `【灵感】${input.idea}`,
    input.genre ? `【类型】${input.genre}` : '',
    input.audience ? `【受众】${input.audience}` : '',
    input.styleHint ? `【风格偏好】${input.styleHint}` : '',
    `请给出 ${input.count} 个差异明显的方案。`
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * 零输入模式：用户没有写作经验，也不提供任何灵感/风格，全部交给 AI 决定。
 */
export function conceptAutoPrompt(input: {
  workType: 'novel' | 'short'
  count: number
  lengthHint?: number
  audience?: string
  genre?: string
  styleHint?: string
}): string {
  const channel = input.workType === 'short' ? '番茄短故事频道' : '番茄免费阅读长篇小说'
  const guide = genreGuideText(input.genre || '')
  return [
    '【模式】全自动选题',
    '用户希望你自主选题。有偏好时采用给定偏好。',
    `请围绕${channel}读者的阅读动机设计故事。当前没有实时榜单数据。请自主决定：题材、受众、叙事文风、主角设定、金手指（若需要）与核心冲突。`,
    input.workType === 'novel' ? `可以从这些番茄品类中选择：${genreMenuText()}` : '',
    `给出 ${input.count} 个差异明显的完整方案：不同题材或不同情绪曲线，不要高度同质化。`,
    input.audience ? `【受众倾向】${input.audience}` : '',
    input.styleHint ? `【风格偏好】${input.styleHint}` : '',
    input.genre ? `【题材倾向】${input.genre}` : '',
    input.lengthHint ? `【篇幅】${input.lengthHint}${input.workType === 'short' ? ' 字' : ' 章'}` : '',
    guide,
    '不要向用户提问，不要解释你的选择，不要输出方案以外的内容。',
    '每个方案都必须能直接开写：主角清晰、冲突具体、开篇有钩子。'
  ]
    .filter(Boolean)
    .join('\n')
}

export function conceptToBiblePrompt(concept: ConceptOption, book: Book): string {
  return [
    `【书名】《${book.title}》`,
    `【类型】${book.genre}`,
    `【标签】${book.tags.join('、')}`,
    `【简介】${book.synopsis}`,
    `【主角】${concept.protagonist}`,
    `【金手指】${concept.goldenFinger}`,
    `【核心爽点】${concept.sellingPoints.join('；')}`,
    `【开篇场景】${concept.openingScene}`,
    concept.mainline ? `【主线句】${concept.mainline}` : '',
    `【规划章节数】${book.targetChapters}`,
    '请输出完整设定库。'
  ]
    .filter(Boolean)
    .join('\n')
}

export function volumeOutlinePrompt(book: Book, bibleDigest: string): string {
  return [
    `【书名】《${book.title}》`,
    `【简介】${book.synopsis}`,
    `【目标章节数】${book.targetChapters}`,
    `【设定摘要】\n${bibleDigest}`,
    '请输出分卷大纲。'
  ].join('\n')
}

export function chapterOutlinePrompt(input: {
  book: Book
  volumeTitle: string
  volumeGoal: string
  fromChapter: number
  count: number
  contextDigest: string
  openForeshadowing: string[]
}): string {
  const c = input.book.concept
  const conceptLine = c
    ? `【核心构思】主角：${c.protagonist || '未定'}｜金手指：${c.goldenFinger || '无'}｜开篇：${c.hook || '无'}｜看点：${(c.sellingPoints || []).join('、') || '无'}`
    : ''
  return [
    `【书名】《${input.book.title}》`,
    `【类型】${input.book.genre || '未定'}｜标签：${(input.book.tags || []).join('、') || '无'}`,
    `【简介】${input.book.synopsis || '无'}`,
    conceptLine,
    `【当前卷】${input.volumeTitle}｜目标：${input.volumeGoal}`,
    `【起始章号】第 ${input.fromChapter} 章，生成 ${input.count} 章细纲`,
    `【前文脉络】\n${input.contextDigest}`,
    input.openForeshadowing.length ? `【待回收伏笔】${input.openForeshadowing.join('、')}` : '',
    '请输出细纲 JSON。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function summaryUserPrompt(chapterNo: number, title: string, content: string, openForeshadowing: string[] = []): string {
  return [
    openForeshadowing.length
      ? `【本书已有的未回收伏笔】\n${openForeshadowing.map((n) => `- ${n}`).join('\n')}\n本章内容如果是其中某一条的延续，不要用新的名字再登记一次；确实出现了全新的伏笔才登记。`
      : '',
    `【第 ${chapterNo} 章 ${title}】`,
    content
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function coverPromptUser(book: Book): string {
  return [`【书名】《${book.title}》`, `【类型】${book.genre}`, `【标签】${book.tags.join('、')}`, `【简介】${book.synopsis}`].join('\n')
}
