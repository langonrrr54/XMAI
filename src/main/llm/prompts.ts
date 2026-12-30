/**
 * 提示词工厂：全部创作环节的系统指令与结构化输出协议。
 * 设计原则：
 * 1) 强制结构化 JSON，便于程序消费；
 * 2) 正文只输出小说原文，禁止解释、标题、Markdown；
 * 3) 明确反 AI 腔清单，压低模板化表达；
 * 4) 所有约束都写成"可检查的规则"，而不是形容词。
 */
import type { Book, ConceptOption, ConsistencyIssue, StyleProfile } from '@shared/types'
import { GENRE_GUIDES, genreCraftText, genreGuideText, genreMenuText } from './genreGuide'
import {
  CHAPTER_END_RULE,
  CHARACTER_RULE,
  chapterWordRange,
  FORESHADOWING_RULE,
  GOLDEN_FINGER_RULE,
  HUMAN_VOICE_RULE,
  LANGUAGE_RULE,
  MAINLINE_RULE,
  MULTILINE_RULE,
  PACING_RULE,
  PACKAGING_RULE,
  POV_RULE,
  RICHNESS_RULE,
  RHYTHM_RULE,
  SHORT_STORY_RULE,
  STIFF_STYLE_RULE,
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
7. 控制段落长度：单段不超过 4 行；重要转折可独立成段。
8. 按"本章任务"和"本章节拍"写：其中列出的每一件事都要在正文里真的发生，不能漏掉，也不能换成另一件事。
   节拍写明在什么场合、由谁、做什么，就照着写（写的是"整理遗容时发现疑点"，就要有一段整理遗容的戏，而不是在别的地方碰到）。
   细纲里安排回收的伏笔、兑现的承诺，本章必须写到。
9. 规则和设定里的限制，正文不能悄悄越过：能力有次数、时长、代价或触发条件的，每次使用都要守着这些条件；
   如果情节确实需要出现例外，必须在正文里给出解释（是谁、因为什么、付出了什么），不能当作没这回事。
10. 钱、证件、信件、遗物这类东西的来路和去向要接得上：前文它在谁手上、是现金还是存折，本章它换了手或换了样子
    （取出来、交出去、还回去、弄丢），就要用一句话交代是谁、在什么时候办的；不能上一章还是存折里的余额，这一章直接成了手里的现金。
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
8. 单段不超过 4 行；不写作者旁白式点评。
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
    // 实测两本书的前三章：金手指都拖到第 2 章才出现，主角到第 3 章才第一次赢。冲着设定来的读者，
    // 等不到金手指出现就可能走了。所以前三章的安排再细一点
    '- 前三章的安排要抓人：第 1 章的前三分之一之内，金手指（或本书最核心、最吸引人的设定）就要登场，不要拖到第 2 章；第 1~2 章里主角至少有一次小的胜利（小反击、小翻盘、让人解气的场面），不要让他前两章一直挨打；第 3 章完成第一次大的反击。',
    // 实测分卷大纲把设定里的"杂役院管事刘三刀"另起了一个名字，后面每章细纲又各写各的，同一个人在大纲里有两个名字。
    // 已经有名字的人物，一律用设定库里的名字；不要给只以身份出现的人（某个管事、某个长老）另起名字，需要时写身份
    '- 人物、势力、地点、物品的名字一律用设定摘要里已有的名字，一个字都不要改，也不要另起别名、绰号或简称。',
    '- 设定里只写了身份、没有写名字的人物（例如"杂役院管事"），不要替他起新名字，按身份称呼（如"杂役院管事"）。',
    '- 全文用中文，不要夹英文词。',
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
    // 读者决定追不追，看的是前三章。实测金手指拖到第 2 章、主角到第 3 章才第一次赢，开头会显得慢
    '- 第 1 章的前三分之一之内，就要安排金手指（或本书最核心、最吸引人的设定）登场，不要拖到第 2 章；这一章里主角还要有一次锋芒毕露的小场面。',
    '- 第 1~2 章合计，主角至少有一次实实在在的小胜利（反击成功、扳回一局、让对手吃个亏），不要前两章一直挨打；第 3 章再完成第一次大的反击。',
    '- 章名 4~10 字，带悬念，不要剧透结局。',
    // 同一个人在设定、分卷大纲、细纲里必须叫同一个名字，否则写出来的正文里名字会混
    '- 人物、势力、地点、物品的名字一律用"前文脉络"和"当前卷"里已有的名字，一个字都不要改，也不要另起别名、绰号或简称；只以身份出现的人按身份称呼，不要替他起新名字。',
    '- 全文用中文，不要夹英文词。',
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
    '【记忆使用规则】上下文给出的设定与人物状态是既定事实，不得改写；结尾不要留下未解释的核心悬念。',
    HUMAN_VOICE_RULE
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
- 金手指（或者这本书最核心、最吸引人的那个设定）必须在本章前三分之一之内登场。读者是冲着它来的：拖到章节后半，甚至拖到第二章才出现，一部分读者在看到它之前就走了。
- 这一章就要亮出全书第一个爽点或悬念，它必须和主线、人设直接相关。
- 这一章要让读者看到主角的锋芒：他凭本事或金手指赢下一小步、让欺压他的人吃个小亏，或者凭一句话、一个举动让对手和旁人对他刮目相看。不要让他整章只会忍。
- 背景信息全部通过冲突中的对话和动作带出，不要单独讲解。
- 本章出场人物不超过三个，每个出场的人都要对剧情有用。
- 开篇的冲突要具体、接地气，最好是读者身边会发生的事，不要一上来就是宽泛的"生死抉择"。`
      : chapterNo === 2
        ? `【第二章 · 黄金三章之二】
- 麻烦升级：对手更难对付，代价更大。
- 金手指已经在第一章登场。这一章让它在主角最危急的时刻再次发挥作用，最好让读者看到它新的用法或它的限制，知道它之后还能继续变强。
- 到本章结束时，主角必须已经有过至少一次实实在在的小胜利：反击成功、扳回一局、夺回一件东西，或者让对手吃个亏。前两章如果主角一直在挨打、从没还过手，读者会走；第一次大的胜利留给第三章，但小的痛快前两章就要给。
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
    `【字数】正文 ${chapterWordRange(wordsPerChapter).min}~${chapterWordRange(wordsPerChapter).max} 个汉字。`,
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
    // 番茄官方"投稿前必查"的文字与排版自查：写的时候就照着写，不要等审校再查出来
    LANGUAGE_RULE,
    '【记忆使用规则】上下文给出的"设定库/摘要/伏笔"是既定事实，不得改写；如果需要新设定，只能补充细节，不能推翻旧设定。',
    // 放在最后：写完上面所有要求之后，再用这一条检查文字像不像真人写的
    HUMAN_VOICE_RULE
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
  /** 重写时带上：上一版正文被审校指出的问题，这一版必须避免 */
  avoid?: string[]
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
    input.avoid?.length
      ? [
          '【上一版正文被审校指出的问题：这一版必须避免，动笔前先想清楚怎么绕开，写的时候逐条对照】',
          ...input.avoid.map((item, i) => `${i + 1}. ${item}`)
        ].join('\n')
      : '',
    // 这个题材的写法和最容易犯的错，写每一章时都提醒一遍
    genreCraftText(input.book.genre || ''),
    blocks,
    input.previousTail ? `【上一章结尾原文（必须无缝衔接）】\n${input.previousTail}` : '',
    '现在开始写本章正文。直接输出正文，不要任何前缀。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** 从这一章的大纲里取出安排好的结尾（"结尾钩子：……"那一行）。没有安排时返回空字符串 */
export function endingHookOf(outline: string): string {
  const line = String(outline || '')
    .split('\n')
    .find((l) => /^\s*结尾钩子[:：]/.test(l))
  return line ? line.replace(/^\s*结尾钩子[:：]\s*/, '').trim() : ''
}

/**
 * 检查一章的结尾写完了没有。只问这一件事。
 *
 * 写完一章后，软件要确认这一章收在了大纲安排的结尾上。整章审校时这一项常常被漏掉
 * （同一章一次能看出来，一次看不出来），所以单独问：问题越单一，越不容易漏。
 * 交给模型的是这一章安排好的结尾和正文最后的几段
 */
export function endingCheckSystem(): string {
  return [
    '你是连载小说的责任编辑。作者交来一章，你要判断的只有一件事：这一章的结尾写完了没有。',
    '没有写完有两种：',
    '- 正文停在半截：最后一两段里的人物正要说话、正要做一件事，或者一句话没说完，后面就没有了。',
    '- 收错了地方：这一章安排好的结尾（下面会给出）在正文最后几段里没有写出来，或者只写了一部分。',
    '写完了：正文最后几段就是安排好的那个结尾，事情有了着落，并且停在一个让读者想接着看的画面上。',
    '只输出一个 JSON 对象：{"finished":true,"reason":""}',
    'finished 为 false 时，reason 用一句话说明停在哪里、还差什么。'
  ].join('\n')
}

/** 检查结尾时给模型的材料 */
export function endingCheckUserPrompt(hook: string, tail: string): string {
  return [
    `【这一章安排好的结尾】${hook || '（这一章没有安排结尾：只要正文不是停在半截，就算写完了）'}`,
    `【正文最后几段】\n${tail}`,
    '这一章的结尾写完了吗？'
  ].join('\n\n')
}

/**
 * 接着把这一章的结尾写完。
 * 用在审校发现"这一章没有写完"的时候：正文停在了半截，大纲上安排的结尾没有写出来。
 * 写法要求和写整章一样（文风、这个题材的写法、像真人写的），只是从正文现在的末尾接着往下写
 */
export function continueChapterSystem(style: StyleProfile | null, wordsPerChapter: number, chapterNo: number, genre: string): string {
  return [
    writerSystem(style, wordsPerChapter, false, chapterNo),
    '',
    '【这一次的任务：接着写完】',
    '下面给出的正文是这一章已经写好的部分，它停在了半截。请从它最后一句接着往下写，把这一章写完。',
    '- 接着写的内容直接接在原文后面，所以不要重复原文已经写过的任何内容，不要重新开头，不要加"接着上文"之类的话。',
    '- 按照给出的本章任务和结尾钩子把没写出来的部分写完：大纲上安排的事情都要发生，这一章要收在大纲安排的结尾上。',
    '- 已经写过的部分当作定稿：不要改写它，也不要写出和它矛盾的内容。人称、时态、人物的名字和称呼都和原文保持一致。',
    '- 只写这一章剩下的部分，不要写到下一章去。结尾要落在一个让读者想接着看的点上。',
    '- 篇幅：接着写的部分通常在 200~500 字之间，按这一章还差多少内容来定，不要为了凑字数拖长。',
    '直接输出接着写的正文，不要任何前缀和解释。'
  ]
    .join('\n')
}

/** 接着写完这一章时给模型的材料 */
export function continueChapterUserPrompt(input: {
  book: Book
  chapterNo: number
  chapterTitle: string
  outline: string
  content: string
  /** 正文末尾交给模型看的长度 */
  tailLength?: number
}): string {
  const tail = input.tailLength && input.tailLength > 0 ? input.content.slice(-input.tailLength) : input.content
  return [
    `【作品】《${input.book.title}》`,
    `【本章】第 ${input.chapterNo} 章 ${input.chapterTitle}`,
    input.outline ? `【本章任务（结尾钩子在这一项里）】\n${input.outline}` : '（这一章没有大纲：按正文已有的走向，把停在半截的这一场戏写完，并收在一个让读者想接着看的点上）',
    '【这一章已经写好的正文（接在它后面继续写）】',
    tail,
    '',
    '请从上文最后一句接着往下写，把这一章写完。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 把写超了的一章压回字数范围：情节、人物、节拍都不变，保留结尾钩子，只删重复和闲笔。
 * 和写作提示拼在一起用（文风、题材写法、像真人写的这些要求都还在）
 */
export function condenseChapterSystem(minWords: number, maxWords: number, harder = false): string {
  return [
    `【这一次的任务：压缩篇幅】下面给出的这一章写超了字数。请在情节、人物、节拍都不变的前提下，把它压缩到 ${minWords}~${maxWords} 个汉字。`,
    // 第二次压缩：上一次压得不够。明确告诉模型还差多少，并指出它上次保留得太多的地方
    harder ? `上一次已经压缩过一遍，但字数还是超了。这一次必须压进 ${minWords}~${maxWords} 字，宁可多删，也不能超。` : '',
    '- 大纲安排的每一件事都要保留，结尾的钩子必须保住（可以精简说法，不能删掉或换成别的结尾）。',
    '- 删掉的是：重复的描写、与主线无关的闲笔、过多的环境和心理铺陈、意思重复的句子；啰嗦的说法改简洁。',
    '- 不要新增任何情节、对话、人物或设定，不要提前写后面章节的内容。',
    // 实测：压缩时模型把"十一个签名全是同一个名字"改成了"七八个不同的名字"，把一条线索的意思改掉了
    '- 压缩只是删减和缩短，不是改写。正文里的事实一个都不许变：人名、称呼、数量、金额、时间、地点、谁做了什么、线索是什么、人物的判断和结论，'
      + '都要和原文保持一致（原文说"十一个签名都是郑安"，压缩后还必须是这个意思）。拿不准的句子宁可整段照抄，也不要换个说法。',
    '- 压缩后仍然要是完整、通顺的一章。直接输出压缩后的正文，不要解释。'
  ].join('\n')
}

export function condenseChapterUserPrompt(goal: string, beats: string[], content: string, rules = ''): string {
  return [
    rules ? `【这本书的核心设定（压缩时不能和它冲突，也不能改动它）】\n${rules}` : '',
    goal ? `【本章任务】${goal}` : '',
    beats.length ? `【本章节拍】\n${beats.map((b, i) => `${i + 1}. ${b}`).join('\n')}` : '',
    `【需要压缩的正文】\n${content}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * 把一句话里夹着的英文词换成中文。实测生成大纲时，模型会在中文里夹一两个英文词
 *（"秦烛摸着 newfound 的开脉契机""叶临渊 privately 收到一封密信"），交给写作模型后容易被原样抄进正文。
 * 只改带英文词的句子，其余文字一字不动。返回 null 表示没有可改的
 */
export function rewriteStrayEnglishSystem(): string {
  return [
    '你是中文小说的编辑。下面每一行是一段中文里夹着英文词的句子。请把每个英文词换成意思相同、符合上下文的中文说法，其余文字保持原样。',
    '- 英文词多半是模型随手写进去的副词、形容词或动词（例如 newfound 是"新得的"，privately 是"私下"，witness 是"见证人"），按上下文选最自然的中文词。',
    '- "甲 vs 乙"这样的写法改成"甲对乙"或"甲与乙的冲突"。',
    '- 不要改写其它内容，不要增删情节，不要改变句子的长短和语气。专有名词、缩写（如 DNA、GPS）不算夹了英文词，原样保留。',
    '输出一个 JSON 对象，顺序和输入一致：{"lines":["改好的第一句","改好的第二句"]}',
    '只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

export function rewriteStrayEnglishUserPrompt(lines: string[]): string {
  return lines.map((line, index) => `${index + 1}. ${line}`).join('\n')
}

/* ------------------------- 审校 ------------------------- */

export function reviewSystem(workType: 'novel' | 'short', chapterNo: number, genre = ''): string {
  return [
    '你是连载小说的责任编辑，负责在发布前找错。',
    '请只报告"确定的问题"，不要为了凑数编造。检查维度：',
    '1. 设定冲突：与设定库/前文矛盾（等级、身份、地理、时间）；前文立下的规矩后文随手就破；前面埋下的伏笔和最终揭晓的对不上。',
    '   情节违背常识：物理、医学、法律、人情世故上明显站不住，而这本书并没有为它另外立过规则（比如一氧化碳中毒的死者嘴唇应该是樱桃红色，却写成乌青）。',
    '   能力越界：主角的能力超出了设定里的规则，或者想用就用、没有次数、时长、代价上的限制，每个难题都被新冒出来的功能轻易解决；对照核心设定里关于能力的硬设定逐条核对。',
    '2. 时间线：事件先后不合理、昼夜/路程错乱；',
    '   特别核对需要计算才能发现的对不上之处：把正文里的时刻、时长、数量、年龄、金额逐一算一遍。例如正文写了"22:59 开始、23:41 完成"，那就是 42 分钟，如果同一段又说"正好九十五分钟"，就是矛盾。这类问题读者一算就能发现，必须指出来；',
    '   报告数字、字数、数量的问题之前，必须先回到原文逐字逐个数一遍或算一遍，并把过程写进 evidence（例如原文写作「五个字」，实际数出来也是 5 个字，就不算问题）。原文其实对得上就不要报告；自己没有数过、算过的，一律不要报告。',
    '3. 人物（对照下面的自查清单逐项看）：',
    '   人设崩塌：人物做了和他一贯的行事方式相反的事，却没有足够的原因或过程（前期杀人如麻，后期突然心软；久经沙场的人遇袭就慌了手脚）。',
    '   动机空洞：人物的行动只是为了推动剧情，看不出他为什么要这么做；删掉他的行动，故事毫无影响。人物的过往要分段穿插着交代，不要一次性倒完，也不要写和剧情无关的回忆。',
    '   转变过快：性格、立场、认知突然切换，没有前文的小变化作铺垫（上一章还退让，这一章就义无反顾）。转变前后要有能对比的行为或态度，中间有挣扎和反复。',
    '   反派降智：反派在关键情节突然判断失误、自曝计划、放虎归山；主角赢是因为对手接连犯错，而不是因为主角更高明。反派的失败应当能从主角更高明、或反派自己的立场和信息局限解释。',
    '   反派没有分量：反派没有自己的准备和后手，对主角造不成实际的压力，只是来送经验的。',
    '   主角被动：关键选择都是别人替他做的，靠反派推动、靠配角支招、靠巧合获救；脱困之后不承担任何后果。主角脱困应当主要靠自己的能力或提前的准备，重要的胜利要付出真实的代价。',
    '   配角工具人：配角只在主角需要时出现（要情报就送情报、要挨揍就闯祸），用完就消失，没有自己的目标和来由。主要配角要有能被认出来的说话习惯或细节，离场也要有交代。',
    '   对话出戏：所有人说话一个腔调，遮住名字分不出是谁说的；情绪全靠"他愤怒地说""她伤心地哭"这类旁白硬贴；台词只是在重复读者已经知道的信息。每句台词都应当推进情节、表现人物或带来新信息，三样都不占的台词是多余的。',
    '4. 逻辑：因果断裂、巧合过多、反派没有理由地为恶；',
    '5. 重复：与前文重复的情节或桥段；',
    '6. 文风与文字：AI 腔、总结式叙述、说教，以及下面文字自查清单里的问题。',
    '   视角：一章里观察事情的人要固定，不要一会儿从主角的眼睛看、一会儿又写只有别人才知道的事。用有辨识度的称呼代替模糊的"他""她"，不要让读者猜这句话说的是谁。',
    LANGUAGE_RULE,
    workType === 'short'
      ? '从短故事读者视角检查：核心事件是否有结果，反转能否在前文找到依据，结尾是否回应开篇，主角是否长期隐忍而没有反击。'
      : [
          // 前三章是读者决定追不追的关键，除了首次阅读者的检查，也照样核对本章任务和节拍
          chapterNo <= 3
            ? '从首次阅读者视角重点检查：读完第一章能否说清主角是谁、他想要什么、什么在拦着他；是否用背景设定或日常流程开场；是否在开篇 1000 字内进入冲突；出场人物是否过多；第一个爽点或悬念是否出现。'
            : '',
          // 读者决定追不追，看的是前三章。这两条没做到，要让自动修稿去改
          chapterNo === 1
            ? '开篇抓人（必须核对）：这本书的金手指（或最核心、最吸引人的设定）是否在本章前三分之一之内就登场了？如果它到章节后半才出现，甚至本章完全没有出现，读者要等很久才看到自己冲着来的东西，这是要指出的问题。另外，本章里主角有没有过一次露锋芒的小场面（赢下一小步、让对手吃个小亏、让旁人刮目相看）？整章只会忍让、毫无还手，也要指出。'
            : '',
          chapterNo === 2
            ? '开篇抓人（必须核对）：到本章结束为止，主角是否已经有过至少一次实实在在的小胜利（反击成功、扳回一局、夺回一件东西、让对手吃个亏）？如果前两章主角一直在挨打、从没还过手，读者会弃书，这是要指出的问题。金手指在第一章应该已经登场：如果它到本章才第一次出现，也要指出。'
            : '',
          '检查本章是否推进了人物选择或事件结果，是否有新的信息、目标或危机，是否只有前情复述的段落，是否结束在情节节点上。',
          '章尾是否留下了新麻烦、新情况或反转，让读者想看下一章；还是事情全部说完、平平淡淡地结束了。',
          '本章每一场戏演完之后，人物的处境或掌握的信息是否发生了变化；有没有一场戏看完之后什么都没变、删掉也不影响的。',
          // 本章任务和节拍写在材料的最后一项，审校时要对照：安排的每件事是否都真的写出来了
          '对照上面"本章任务"里列出的节拍：每一件事是否都在正文里发生了。有没有漏掉的（比如安排在整理遗容时发现疑点，正文里却根本没有整理遗容这场戏），或者被换成另一件事的；安排在本章回收的伏笔、兑现的承诺，有没有写出来。',
          '长篇还要检查：本章或最近几章里，重要配角是不是很久没有出现、也没有交代去向；设定与事实清单里的待回收伏笔，有没有已经过了计划回收的章号却没有任何交代；本章的冲突是不是和前面某个阶段几乎一样（同样是"被看不起—反击—升级"），只是换了地点和人物。'
        ]
          .filter(Boolean)
          .join('\n'),
    '读者体验问题归入 logic 或 style。引用原文，说明影响，给出一条可执行的修改建议。不要预测阅读量或收益。',
    // 这个题材的写法：审校时对照着查，比如悬疑类的"真相有没有前面的线索支撑"
    genreCraftText(genre),
    OUTPUT_JSON_ONLY,
    'JSON 结构：{"issues":[{"type":"setting|timeline|character|power|logic|repetition|style","severity":"low|medium|high","description":"","evidence":"","suggestion":"","sameAs":0}],"score":0}',
    'sameAs：材料里如果有一份带编号的问题清单（"以前在这一章发现过的问题"或"第一遍审校已经找到的问题"），而这一条就是清单中的某一条（同一件事，即使说法不同），填那一条的编号；是新发现的问题就填 0 或不填。材料里没有清单时填 0 或不填。',
    'score 为 0~100 的整体质量分。'
  ].join('\n')
}

/**
 * 修改之后的复核说明。
 * 全章每重新审一遍，模型都会挑出几个上次没提的小地方，每遍挑的还不一样；改完一轮又冒出几个，永远审不完
 * （实测：改好 7 个，又冒出 3 个；再改好 2 个，又冒出 1 个和修改无关的）。
 * 所以改过之后的复审只做两件事：上一次的问题改好没有；改过的地方有没有改出新的毛病
 *
 * @param changedParagraphs 这次修改过的段落，已经按"（第 N 段）"标好
 */
export function reviewRecheckNote(changedParagraphs: string): string {
  return [
    '【这一次是修改之后的复核】这一章已经完整审过，并且按审校意见修改过。这一次只做两件事：',
    '1. 对照"以前在这一章发现过的问题"，逐条确认现在还在不在。还在的，要在 evidence 里引用现在正文里的原句；已经改好的，不要再列。',
    '2. 只检查下面"这次修改过的段落"：修改有没有带来新的前后不一致，比如人名、称呼、钱数、时间、日期、物件的来路去向和别处对不上。',
    '除这两件事以外，不要提出新的问题：这一章其余的地方已经完整审过，不需要再挑。',
    '',
    '【这次修改过的段落】',
    changedParagraphs
  ].join('\n')
}

/**
 * 把问题的描述整理成"只说问题本身"的样子。
 * 审校每次写描述时常带着"上次指出的""原样保留""仍"这类说法，那是它对照当时的正文得出的。
 * 这样的描述存进记录、下次又原样交给审校，会让它以为问题还在，不去认真看现在的正文。
 *
 * 做法：按标点把描述拆成一小段一小段。只说"这件事还在"的小段（如"问题原样保留"）整段去掉；
 * 其余小段里，开头的"上次指出的"和句中的"仍""依旧"去掉，问题的内容原样保留
 */
export function plainIssueDescription(description: string): string {
  // 开头的"上次指出的""上一稿遗留的"（后面可带冒号或逗号）
  const LAST = /^(上一稿|上次|上一次|之前|此前)(审校)?(指出|提到|记录|标记|发现|遗留|留下)?(的)?[，,、：:]?\s*/
  // "还在"的各种说法
  const STILL = /依然存在|依旧存在|仍然存在|仍存在|依然在|仍在|还在|原样保留|依旧|仍然|仍未解决|仍未修复|仍未修改|仍未改动|未修复|未改动|未解决|未修改/g
  // 整小段只是在说"问题还在"，没有说出问题的内容
  const STAY = /^(上一稿|上次|上一次|之前|此前)(审校)?(指出|提到|记录|标记|发现|遗留|留下)?(的)?(这个问题|此问题|该问题|问题)?(依然存在|依旧存在|仍然存在|仍存在|依然在|仍在|还在|原样保留|仍未解决|仍未修复|仍未修改|仍未改动|未修复|未改动|未解决|未修改)$/
  /** 去掉空白和标点，用来判断这一小段说了什么 */
  const bare = (s: string): string => s.replace(/[\s，,、。．；;：:]/g, '')
  /**
   * 只清理引号外面的字：引号里是原文，"还在""仍"这类词可能本来就是引文的一部分，删了就把原文改坏了
   * （"他说「他还在门口」"不能变成"他说「他门口」"）
   */
  const QUOTE = /([「『“"][^」』”"\n]*[」』”"])/g
  const outsideQuotes = (s: string, fn: (part: string) => string): string =>
    s
      .split(QUOTE)
      .map((part, index) => (index % 2 === 1 ? part : fn(part)))
      .join('')
  const out: string[] = []
  // 描述中间插进来的"上次怎么说"，整段去掉（连同前后的逗号或括号），只留问题本身：
  // "……重复叙述，前几轮已指出但正文未改：先写……" -> "……重复叙述：先写……"
  // "……指向不明（对应清单第1、9条，未改）。按硬设定……" -> "……指向不明。按硬设定……"
  const BRACKET = /[（(]\s*(?:对应|见|同|参见|即)(?:上面|之前|以前|前文|清单|上次|上一稿)?(?:清单|列表)?(?:中|里)?(?:的)?第?\d+(?:\s*[、和及]\s*第?\d+)*条(?:问题)?[，,]?\s*(?:仍|依旧|还)?(?:未|没有)?(?:修改|改动|修复|解决|改)?(?:掉)?(?:。)?[）)]/
  let text = String(description)
  // 逗号后面紧跟"上次怎么说"，再接冒号：连同冒号前那个逗号一起处理
  text = text.replace(/[，,]\s*(?:前几轮|前两轮|前一轮|上几轮|上两轮|上一轮|前几次|上一稿|上次|上一次|之前|此前)(?:审校)?(?:已|曾)?(?:指出|提到|发现|记录|遗留|留下)(?:的)?(?:第?\d+(?:、第?\d+)*条)?(?:问题)?(?:仍|依旧|还)?(?:未|没有)?(?:被)?(?:修改|改动|修复|改|解决)?(?:，)?(?:但|而)?(?:正文|原文|作者)?(?:仍|依旧|还|都)?(?:未|没有)?(?:修改|改动|修复|改|解决|落实)?\s*[：:]/g, '：')
  text = text.replace(BRACKET, '')
  // 保留原来的分段（句号、分号、换行都算）
  for (let piece of text.split(/([。；;！？]|\n)/)) {
    if (/^[。；;！？\n]$/.test(piece)) continue
    piece = piece.trim()
    if (!piece) continue
    // 只是在说"问题还在"的一小段：去掉
    if (STAY.test(bare(piece))) continue
    piece = piece.replace(LAST, '')
    // 去掉"还在"的说法（引号里的原文不动）。说法前后的字都保留，中间隔着的标点也保留
    piece = outsideQuotes(piece, (seg) => seg.replace(STILL, ''))
    // 说法在最后，"问题"是这句的主语时（前面是逗号，或者前面只有"这个/此/该"），把"问题"和逗号一起去掉：
    // "……缺动机，问题原样保留" -> "……缺动机"。
    // "能力越级的问题仍在"里的"问题"是名称的一部分，保留
    if (/(?:^|[，,、；;：:])\s*(?:这个|此|该)?问题$/.test(piece)) piece = piece.replace(/[，,、；;：:]?\s*(?:这个|此|该)?问题$/, '')
    // 说法在开头（"这个问题依然存在：早晨……"）：开头的"问题："去掉
    if (/^(?:这个|此|该)?问题[：:]/.test(piece)) piece = piece.replace(/^(?:这个|此|该)?问题[：:]/, '')
    piece = outsideQuotes(piece, (seg) => seg.replace(/仍|依旧|依然/g, '')).replace(/^[，,、；;：:\s]+|[，,、；;：:\s]+$/g, '')
    if (piece) out.push(piece)
  }
  // 每一小段后面补上句号；前后两小段变得一模一样的只留一遍
  const seen = new Set<string>()
  return out
    .filter((p) => {
      const key = bare(p)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .map((p) => (/[。；;！？]$/.test(p) ? p : p + '。'))
    .join('')
    .trim()
}

/** 复核旧问题时的系统提示：只判断旧问题在现在的正文里还在不在 */
export function reviewStaleSystem(): string {
  return [
    '你是连载小说的责任编辑。作者根据你上次的审校意见修改了这一章，现在需要你确认哪些意见已经落实、哪些还没有。',
    '只按现在的正文判断，逐条核对，不要顺着问题描述里的说法下结论。',
    OUTPUT_JSON_ONLY
  ].join('\n\n')
}

/**
 * 单独复核几个旧问题：它们在这一章现在的正文里还在不在。
 * 用在审校说"正文改过的地方问题还在"、却没有指出现在正文里的原句的时候
 */
export function reviewStalePrompt(
  issues: { no: number; description: string; evidence?: string; suggestion?: string }[],
  facts: string,
  content: string
): string {
  const list = issues
    .map(
      (i) =>
        `${i.no}. ${i.description}` +
        (i.evidence ? `\n   当时找到的依据：${i.evidence}` : '') +
        (i.suggestion ? `\n   当时的修改建议：${i.suggestion}` : '')
    )
    .join('\n')
  return [
    '【设定与事实清单】',
    facts || '（无）',
    ['【需要逐条复核的旧问题】', '这一章的正文在发现下面这些问题之后被修改过。请逐条判断：这个问题在现在的正文里是否还存在。', list].join(
      '\n'
    ),
    '【现在的正文】',
    content,
    [
      '判断要求：',
      '- 逐条找到正文里和它有关的地方，看现在写的是什么，按现在的文字判断，不要顺着描述里的说法下结论。',
      '- 还在：stillThere 填 true，并把现在正文里仍然有问题的那句话原样抄进 evidence（用引号引起，一字不差）。',
      '- 已经改好，或者现在的写法已经不成问题：stillThere 填 false，evidence 留空。',
      '',
      'JSON 结构：{"checks":[{"no":1,"stillThere":true,"reason":"","evidence":""}]}',
      '每一个旧问题都要有一条对应的结果。'
    ].join('\n')
  ].join('\n\n')
}

/**
 * 审校材料。
 * outline：这一章的任务和节拍。审校要对照它，看安排的每件事是否都在正文里发生了。
 * earlierIssues：一份编号的问题清单，让审校对照现在的正文再看一遍。
 * 同一个问题，审校每次的说法都不同，软件没法靠比对文字认出是同一个，所以让模型自己说出
 * "这次的每一条对应清单里的第几条"。
 * 清单有两种：
 * - 这一章以前审校留下、还没解决的问题（firstPass = false）。正文在这之后可能改过，
 *   其中有的可能已经不存在；审校习惯顺着描述里的"原样保留"再报一遍，所以描述只给它问题本身
 * - 同一次审校里第一遍刚找到的问题（firstPass = true）。第二遍带着它再读一遍，把第一遍漏掉的补上
 */
export function reviewUserPrompt(
  content: string,
  facts: string,
  earlierIssues: { no: number; description: string }[] = [],
  outline = '',
  opts: { firstPass?: boolean; changed?: number[]; recheck?: string } = {}
): string {
  // 修改之后的复核：只看旧问题改好没有、改过的地方有没有改出新毛病（见 reviewRecheckNote）
  const recheck = opts.recheck && !opts.firstPass ? reviewRecheckNote(opts.recheck) : ''
  if (!earlierIssues.length) {
    return ['【设定与事实清单】', facts || '（无）', outline.trim() ? `【本章任务与节拍】\n${outline.trim()}` : '', '【待审章节正文】', content, recheck, '请输出审校结果。']
      .filter(Boolean)
      .join('\n\n')
  }
  const needQuote = new Set(opts.changed || [])
  // 旧问题只说问题本身，不带"原样保留"这类上一次的说法
  const earlier = earlierIssues.map((p) => ({
    no: p.no,
    description: opts.firstPass ? p.description : plainIssueDescription(p.description) || p.description
  }))
  // 同一次审校的第二遍：清单是第一遍刚找到的问题
  const heading = opts.firstPass ? '【第一遍审校已经找到的问题】' : '【以前在这一章发现过的问题】'
  const intro = opts.firstPass
    ? '下面是这一章第一遍审校已经找到的问题，列在这里免得重复。请再读一遍正文，看有没有漏掉的问题。'
    : '下面这些是以前审校时发现的问题，列在这里只是提醒。正文在这之后可能已经修改过，其中有的可能已经不存在了。'
  return [
    '【设定与事实清单】',
    facts || '（无）',
    outline.trim() ? `【本章任务与节拍】\n${outline.trim()}` : '',
    [
      heading,
      intro,
      '请对照下面"待审章节正文"现在的文字逐条判断，不要根据描述里的措辞下结论：',
      ...earlier.map((p) => `- 第${p.no}条：${p.description}`),
      opts.firstPass
        ? '第一遍找到的问题如果确实存在，写进 issues，并在 sameAs 里填它的编号；同时把新发现的问题也写进 issues。'
        : '现在确实还在的，写进 issues，并在 sameAs 里填它的编号；已经改好、现在不存在的，不要写进 issues。',
      needQuote.size
        ? `其中第 ${[...needQuote].join('、')} 条所在的地方，正文在发现问题之后已经修改过。你说其中哪一条还在，就必须在 evidence 里原样引用现在正文中仍然有问题的那句话（用引号引起来，一字不差）；引用不出来，就说明已经改好，不要再报。`
        : ''
    ].join('\n'),
    '【待审章节正文】',
    content,
    recheck,
    '请输出审校结果。'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/* ------------------------- 去 AI 味 ------------------------- */

/**
 * 去 AI 味：只改表达，不改情节。
 * 与 fixSystem 的区别：fix 是修"内容错误"，这里是修"手法痕迹"。
 */
export function deAiSystem(workType: 'novel' | 'short' = 'novel'): string {
  return [
    '你是资深小说编辑，专门处理"AI 写出来的痕迹"。读者觉得不对劲，但说不出哪里不对，问题通常在这些地方。',
    '下面这份清单和写作时的要求是同一份：这里要做的，是把写作时没做到的地方改掉。',
    '',
    HUMAN_VOICE_RULE,
    '',
    // 番茄官方《告别"文风呆板"和"错误排版"》的自查项：去 AI 味时把这些呆板、排版毛病一并改掉
    STIFF_STYLE_RULE,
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
    '- 时间线、数字、物品、伏笔信息。原文写的是多少就是多少，一个数字都不许改；原文没写数字的地方也不要补。',
    '- 不新增任何情节、角色、对话内容。',
    '- 不新增原文没有的动作、物件或细节：不要给人物添上原文没写的烟灰、汗水、表情或小动作，也不要补写原文没有的因果。原文里没点着的烟，不许写出烟灰。',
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

/** 写之前对照核心设定检查细纲：细纲里安排的情节不能和硬设定冲突 */
export function outlineCheckSystem(): string {
  return [
    '你是小说的责任编辑。下面给你这本书的核心设定和某一章的细纲，请检查细纲有没有和核心设定直接冲突的地方。',
    '',
    '什么算冲突：设定里明确写了"只有在某种条件下才会发生""不能发生""有次数、期限或代价"的事，细纲却安排它在条件没有满足时就发生，或者安排它越过设定写明的限制。',
    '例如：设定写"遗言昼夜循环是逾期七天未完成的惩罚"，细纲却安排主角刚接下执念，当晚就整夜听见遗言循环，这就是冲突。',
    '',
    '什么不算冲突：细纲里的人物违规行事、说错话、做出不该做的事（只要设定允许人物这样行动）；设定没有提到的情节；只是写得不够精彩的地方。这些都不是冲突，不要报。',
    '',
    '发现冲突时，写出这一条细纲改写后的样子：只改和设定冲突的那一点，让这一步情节仍然起到原来的作用（该有的悬念、该发现的线索都保留），其余内容照旧。',
    '只改细纲，不要新增情节线、人物或道具。',
    '',
    '只输出一个 JSON 对象，不要输出其它文字：',
    '{"conflicts":[{"beat":"细纲中和设定冲突的那一条的原文（一字不差地照抄）","rule":"它冲突的那条设定的原文（照抄）","why":"一句话说明冲突在哪里","replacement":"这一条细纲改写后的完整写法"}]}',
    '没有冲突就输出 {"conflicts":[]}'
  ].join('\n')
}

export function outlineCheckUserPrompt(rules: string, chapterNo: number, outline: string): string {
  return `【核心设定】\n${rules}\n\n【第 ${chapterNo} 章细纲】\n${outline}\n\n请检查这份细纲有没有和核心设定冲突的地方。`
}

/** 修稿时让模型只给出要改的地方，而不是重写整章。每处要带上原文，软件按原文精确替换 */
export function fixPatchSystem(): string {
  return [
    '你是小说修稿编辑。下面给你一份问题清单和一段正文。',
    '你不需要重写正文，只需要指出"把正文里的哪一段原文，改成什么"。',
    '',
    '【规则】',
    '- 每一处修改都必须从正文里原样抄出一段连续的文字作为"原文"（连同标点，一字不差，不要改写、不要省略中间的字）。',
    '- "改成"写替换这段原文之后的内容。要真正解决问题：该补一句解释的（比如人物为什么突然改口），就把这句解释写进相邻的叙述或动作里；该重写的病句，就整句重写通顺；该调正的数字、时间，就改成算得通的数值，并把依赖它的说法一起调整。',
    // 自动修稿时出现过：原文是人物的推断（"签名之前，那个人练过"），修稿把它改成了肯定的结论（"这两个字被反复练过"）。
    // 推断改成结论，等于替作者改了剧情：人物怎么想，要由作者定
    '- 保持原文的确定程度：原文是人物的推测、疑问或不确定的判断（"也许""像是""大概""只能说""他怀疑"），改完之后仍然要是推测、疑问或不确定的判断，不能改成确定的事实。不要替人物下结论，也不要把原文没有证实的猜测写成已经证实。',
    '- 只改问题清单点名的地方。问题清单没有提到的句子，即使你觉得可以写得更好，也不要动。',
    '- 补的解释要简短、自然，和上下文接得上，读者看不出这里改过。',
    '- 人物动机没交代、缺少心理活动这类问题：在相关的动作或对白后面补一句简短的心理活动或理由（一句话以内），让读者看明白他为什么这样做；不要写成大段解释。',
    '- 不要新增情节、对话、人物或道具，不要删除与问题无关的内容，不要改变故事的走向。',
    '- 能用改一个词、一个数字解决的，就不要改一整句；但小改动解决不了的问题，不要只改几个字敷衍过去。',
    '- 问题是正文和设定冲突（设定对能力、期限、次数、代价写明了条件，正文却在不该出现的时候让它出现了）：以设定为准，不要为了保住原来的情节而留着冲突。可以把这一处改成并不是真的发生了，例如只是人物心里的回响、记忆或担忧。',
    '',
    '输出一个 JSON 对象：{"edits":[{"original":"正文里的一段原文","replacement":"改成的文字","guess":false}]}',
    'guess：这一处原文是不是人物的推测、猜想或还不确定的判断（比如主角根据痕迹推断出的结论、对别人用意的猜测）。是就填 true，否则填 false。',
    'guess 为 true 的修改，replacement 里必须仍然看得出这是推测（保留或换用"大概""像是""他猜""应该"这类说法）。',
    '一个问题可以对应多处修改；如果某个问题无法通过小改动解决，就不要为它输出修改。',
    '只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

export function fixPatchUserPrompt(content: string, issues: ConsistencyIssue[]): string {
  const list = issues
    .map((i, n) => `${n + 1}. [${i.type}/${i.severity}] ${i.description}｜证据：${i.evidence}｜建议：${i.suggestion}`)
    .join('\n')
  return `【问题清单】\n${list}\n\n【正文】\n${content}\n\n请指出需要修改的地方。`
}

/**
 * 第二种修稿方式：精确替换改不动时，只重写和问题有关的那几段。
 * 正文已经按段编号，模型只需要回答"第几段改成什么"
 */
export function fixParagraphSystem(): string {
  return [
    '你是小说修稿编辑。下面给你一份问题清单和一段按段编好号的正文。',
    '你只需要重写其中和问题有关的几段：指出"第几段"，并写出这一段改写后的完整内容。其余段落一个字都不要动。',
    '',
    '【规则】',
    '- 只重写解决问题必须改的段落，能少改就少改；没有被你列出的段落会原样保留。',
    '- 改写后的段落要真正解决问题：人物动机、心理没交代的，就在这一段的动作或对白后面补一句简短的心理活动或理由（一句话以内）；前后照应不上的，把这一段的说法改得和上下文一致。',
    '- 保持原来的人称、语气和文风，读起来要和前后段落接得上，看不出这里改过。',
    '- 不新增情节、人物、道具，不改变故事的走向，不删掉这一段里和问题无关的内容。',
    '- 每一段改写后的长度要在原来那段的一半到两倍之间：不要把一段缩成一句话，也不要借机把一段扩写成一大段。',
    '- 一段改写后仍然是一段，不要在中间空行另起段落。',
    '- 问题是正文和设定冲突（设定对能力、期限、次数、代价写明了条件，正文却在不该出现的时候让它出现了）：以设定为准，不要为了保住原来的情节而留着冲突。可以把这一处改成并不是真的发生了，例如只是人物心里的回响、记忆或担忧。',
    '',
    '输出一个 JSON 对象：{"paragraphs":[{"no":段落的编号,"replacement":"这一段改写后的完整内容"}]}',
    'no 是正文里【第 N 段】的那个数字。只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

export function fixParagraphUserPrompt(numberedParagraphs: string, issues: ConsistencyIssue[]): string {
  const list = issues
    .map((i, n) => `${n + 1}. [${i.type}/${i.severity}] ${i.description}｜证据：${i.evidence}｜建议：${i.suggestion}`)
    .join('\n')
  return `【问题清单】\n${list}\n\n【正文（已按段编号）】\n${numberedParagraphs}\n\n请指出要重写哪几段，并写出改写后的整段。`
}

export function fixSystem(): string {
  return [
    '你是小说修稿编辑。根据问题清单对正文做最小必要修改。',
    '',
    '【修改范围】',
    '- 只改与问题清单直接相关的词句，比如把算错的数字改成对的、把对不上的时间改成一致的。',
    '- 清单之外的每一个字都保持原样：段落顺序、对话内容、人物的动作和心理描写都不要动。',
    '- 不要新增情节、对话、人物、道具或伏笔，也不要删掉与问题无关的内容。修稿不是重写。',
    '- 数字或时间改了之后，要把正文里依赖它的说法一起核对，保证前后算得通、对得上。',
    '- 改动处要和上下文的语气接得上，读者看不出这里被改过。',
    '',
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
    '- stateUpdates：本章发生变化的角色/物品/势力状态（等级、位置、生死、关系、持有物），没有则为空数组。原来有、这一章里没有了的（如交出去的物品、离开的组织、解除的关系），也要写上这一项并写明"无"或"已失去"，否则旧状态会一直留在档案里；',
    '  本章正文里出现过的人和物（哪怕只是被提到），如果它的位置、持有者、处境和之前相比变了，就必须登记，并写清楚现在在哪里、在谁手上、处于什么状况。漏登记会让后面几章一直按旧的位置和状态来写；',
    '  状态字段沿用该条目已有的名字：原来写"位置"就继续写"位置"，不要再造一个"所在地"；状态变了就把值改成新的，没变的字段不用写。',
    '  content 只在这一章新出现的人物或物品时写一句固定介绍；档案里已经有的不用写，软件会保留原来的介绍。不要把"这个人物在本章做了什么"写进 content。',
    '  核心设定（世界观、主线句、硬设定、能力体系）不能在这里更新，不要把它们放进 stateUpdates。',
    '- facts：本章新确立的、未来不能违背的事实。只写本章第一次出现的内容；前面章节已经记过的事实（人物工号、入职时间、已经发生的数量差额等）不要在本章重复写，即使本章又提到了它们；',
    '  facts 里出现的人名、物品名、地名，必须和下面给出的已有名字或本章正文里的写法一字不差，不要写错字（例如不要把"陈广发"写成"陈广元"）。',
    '- foreshadowPlanted / foreshadowResolved：伏笔名，没有则为空数组。',
    '  伏笔的判定标准（三条满足其一才算）：后面必须解释，否则读者会问"为什么会这样"；关系到主线、核心人物或重大反转；不回收会被读者当成漏洞。',
    '  只是一个细节、一件道具、一句台词、一个还没结束的动作，都不算伏笔。不要把正文里每件没解释的小事都登记成伏笔。',
    '  大多数章节没有新伏笔，此时输出空数组。一章最多登记 1 条。',
    '  如果本章的内容是开书时已规划的伏笔的延续，不要用新的名字再登记一次。',
    '  如果本章已经解开了下面某一条伏笔的悬念（哪怕只解开一部分，比如"遗失的馆章"在本章被找到），必须在 foreshadowResolved 里写上它的名字，一字不差；没有解开任何一条就留空数组。',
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

export function summaryUserPrompt(
  chapterNo: number,
  title: string,
  content: string,
  openForeshadowing: string[] = [],
  knownNames: string[] = [],
  currentStates: { name: string; state: Record<string, unknown> }[] = []
): string {
  return [
    openForeshadowing.length
      ? `【本书已有的未回收伏笔】\n${openForeshadowing.map((n) => `- ${n}`).join('\n')}\n本章内容如果是其中某一条的延续，不要用新的名字再登记一次；确实出现了全新的伏笔才登记。\n如果本章已经解开了其中某一条的悬念（哪怕只解开一部分），就在 foreshadowResolved 里写上它的名字，一字不差。`
      : '',
    knownNames.length
      ? `【设定档案里已有的名字】\n${knownNames.map((n) => `- ${n}`).join('\n')}\n本章里出现的人物、物品、地点，如果上面已经有，stateUpdates 里必须一字不差地用上面的名字，不要另起一个新名字（例如已有「J字头档案」，就不要再登记「J字头档案一百四十份」）。正文里用的是称呼（大伯、师父、二儿子）时，也要换成档案里的名字，不要登记成「陈默大伯」这样的新条目。只有确实是新出现的人物、物品、地点，才用新名字登记。`
      : '',
    currentStates.length
      ? `【本章出现的条目现在的状态】\n${currentStates.map((e) => `- ${e.name}：${JSON.stringify(e.state)}`).join('\n')}\n它们的状态如果在本章变了，就在 stateUpdates 里更新：沿用上面已有的字段名，把值改成新的；没变的字段不用写。`
      : '',
    `【第 ${chapterNo} 章 ${title}】`,
    content
  ]
    .filter(Boolean)
    .join('\n\n')
}

