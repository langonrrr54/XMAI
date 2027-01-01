/**
 * 番茄小说「内容标签」词表与自动选标签。
 *
 * 词表快照：2027-01-01，从番茄作家后台「内容标签」弹窗逐项抄录（用户截图，共 356 个）。
 * 标签不分男女频，所有作品用同一套。番茄页面上写的规则：
 * 情节最多 4 个、人设最多 4 个、情感最多 2 个、世界观最多 1 个。
 *
 * 番茄会调整词表；没收录的标签会被 normalizeTagPick 丢弃，避免写入平台上不存在的值。
 */
import type { Book, FanqieTagPick } from '@shared/types'
import { chat, extractJson } from '../llm/client'
import { loadSettings } from '../settings'

export const FANQIE_TAG_SNAPSHOT = '2027-01-01'

export type ContentTagGroup = 'plot' | 'character' | 'emotion' | 'world'

/** 内容标签词表 */
export const NOVEL_TAGS: Record<ContentTagGroup, string[]> = {
  plot: [
    '互撩', '和亲', '独宠', '攻略反派',
    '寄人篱下', '冷宫', '恋爱日常', '流放',
    '门阀斗争', '男二上位', '女扮男装', '强强',
    '深情错付', '失忆', '双向奔赴', '逃婚',
    '天作之合', '休夫', '休妻', '修罗场',
    '选秀入宫', '追妻火葬场', '双穿', '随军',
    '召唤流', '隐居', '异族入侵', '基因改造',
    '记忆篡改', '觉醒天赋', '时间循环', '封地',
    '古武传承', '争霸', '赶山赶海', '黑科技',
    '角色扮演', '家人曝光', '财运亨通', '变身',
    '经营建设', '挂机', '无后宫', '修改背景',
    '百鬼夜行', '抱大腿', '保家卫国', '爆装备',
    '避难所', '抄家', '吃瓜', '抽卡',
    '带货直播', '代嫁代娶', '古墓探秘', '打怪升级',
    '电竞', '第四天灾', '囤物资', '夺嫡',
    '读心', '发育', '捉鬼', '风水秘术',
    '分家', '复仇', '父凭子贵', '附身',
    '赶尸', '高考', '黑化', '黄昏恋',
    '欢喜冤家', '化身', '捡漏', '家长里短',
    '假结婚', '锦鲤', '基建', '绝不原谅',
    '绝症', '科举', '慢穿', '胎穿',
    '群穿', '古穿今', '两界穿梭', '恋综',
    '聊天群', '灵魂互换', '灵气复苏', '历劫',
    '历史直播', '美食', '民国传奇', '宝物秘境',
    '密室逃脱', '末世基建', '逆袭', '虐渣',
    '破案', '气运之子', '全民觉醒', '全民领主',
    '全民转职', '权谋', '全球灾变', '全员恶人',
    '全员火葬场', '驱魔降妖', '入魔', '商战',
    '升学', '收徒', '双修', '双重生',
    '逃荒', '推理', '无限流', '无限物资',
    '一夜情', '游戏入侵', '越狱', '致富',
    '转职', '追夫火葬场', '宗门大比', '末世种田',
    '退婚', '直播', '直播穿越', '鉴宝',
    '荒岛求生', '海洋求生', '豪门世家', '群像',
    '大逃杀', '多宝', '全民神祇', '公路求生'
  ],
  character: [
    '马甲', '女主萌宝', '对照组', '太奶奶',
    '农女', '商女', '穿成女配', '老太太',
    '灰姑娘', '真假千金', '豪门千金', '金丝雀',
    '宠妃', '团宠', '佛子', '夫郎',
    '鬼夫', '精灵', '九千岁', '名媛',
    '王妃', '弃妃', '丫鬟', '主母',
    '总裁', '医妃', '非穿越重生', '皇叔',
    '位尊权重', '继室', '神豪', '勇者',
    '战神', '赘婿', '高手下山', '奶爸',
    '神医', '天才', '师尊', '娇妻',
    '真假少爷', '废材', '海后', '海王',
    '萌宝', '高智商', '富二代', '孤儿',
    '落魄千金', '养女', '暴君', '超凡者',
    '大魔王', '师兄', '嫡福晋', '恶毒女配',
    '反派', '高智商反派', '贵妃', '后妈',
    '狐妖', '奸臣', '间谍特工', '老祖宗',
    '领主', '满级大佬', '美人鱼', '冥王',
    '魔尊', '女帝', '炮灰', '兽人',
    '网红', '王爷', '仙尊', '校霸',
    '邪神', '邪修', '修仙者', '吸血鬼',
    '玄学大佬', '阴妻', '知青', '阎王',
    '主神', '宗主', '双学霸', '学霸',
    '军嫂', '奶妈', '俊女', '职工',
    '非人类', '网红雇佣兵'
  ],
  emotion: [
    '全员重生', '游戏制作', '开局辞退', '旁门左道',
    '追夫', '死对头', '年龄差', '暗恋',
    '暗恋无果', '宠妻', '祈福联姻', '破镜不重圆',
    '奉子成婚', '破镜重圆', '青梅竹马', '闪婚',
    '双向暗恋', '相爱相杀', '先婚后爱', '隐婚',
    '一见钟情', '智性恋', '双宠', '年上',
    '老夫少妻', '水仙', '宠夫', '双洁',
    '救赎', '单箭头', '久别重逢', '无固定cp',
    '无CP', '1v1', '单女主', '无女主',
    '师徒', '病态依赖', '错位爱情', '姐弟恋',
    '浪子回头', '强娶豪夺', '日久生情', '家族联姻',
    '网恋', '人外恋', '替身', '白月光',
    '初恋', '多CP', '和离', '离婚',
    '虐恋情深', '女追男', '前任', '未婚夫',
    '未婚妻', '追妻', '谪仙', '夫管严',
    '妻管严', '妾室'
  ],
  world: [
    '女尊', '兽世', '都市江湖', '军旅',
    '诸天万界', '洪荒', '乡村', '九叔',
    '规则怪谈', '惊悚游戏', '虫族', '仕途',
    '穿剧', '穿书', '位面', '港圈',
    '截教', '70年代', '80年代', '90年代',
    '港综', '韩娱', '机甲', '抗战',
    '历史演义', '赛博朋克', '丧尸', '神话复苏',
    '文娱', '综武', '宋朝', '清朝',
    '大秦', '三国', '大唐', '明朝',
    '宝可梦', '奥特曼', '火影', '西游衍生',
    '封神', '海贼王', '废土', '山海经',
    '综漫', '综影视', '星际', '四合院',
    '如懿衍生', '甄嬛衍生', '红楼衍生', '公版衍生',
    '十日衍生', '斩神衍生', '漫威', '龙珠',
    '龙族', '王者荣耀', '儒道', '末世冰封'
  ]
}

/** 每一组最多能选几个（番茄页面上的规定） */
export const TAG_LIMITS: Record<ContentTagGroup, number> = { plot: 4, character: 4, emotion: 2, world: 1 }

/** 番茄弹窗里每一组的名字 */
export const TAG_GROUP_LABELS: Record<ContentTagGroup, string> = { plot: '情节', character: '人设', emotion: '情感', world: '世界观' }

export const EMPTY_TAG_PICK: FanqieTagPick = { plot: [], emotion: [], character: [], world: [] }

/** 词表（所有作品同一套） */
export function tagVocabulary(): Record<ContentTagGroup, string[]> {
  return NOVEL_TAGS
}

/**
 * 校验并裁剪：只保留词表里的标签，每一组不超过上限，重复的去掉。
 * 旧版本保存过的标签（阅读标签、短故事分类）不在词表里，会被丢弃
 */
export function normalizeTagPick(raw: Partial<FanqieTagPick> | null | undefined): FanqieTagPick {
  const clean = (v: unknown, group: ContentTagGroup): string[] => {
    const allowed = NOVEL_TAGS[group]
    const items = Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []
    const out: string[] = []
    for (const name of items) {
      if (!allowed.includes(name) || out.includes(name)) continue
      out.push(name)
      if (out.length >= TAG_LIMITS[group]) break
    }
    return out
  }
  return {
    plot: clean(raw && raw.plot, 'plot'),
    emotion: clean(raw && raw.emotion, 'emotion'),
    character: clean(raw && raw.character, 'character'),
    world: clean(raw && raw.world, 'world')
  }
}

/** 本地兜底：模型不可用时，按书名、简介和现有标签里出现过的词表标签来选 */
export function guessTagPickLocal(book: Pick<Book, 'title' | 'synopsis' | 'genre' | 'tags'>): FanqieTagPick {
  const text = [book.title, book.synopsis, book.genre, (book.tags || []).join(' ')].join(' ')
  const hit = (group: ContentTagGroup): string[] => NOVEL_TAGS[group].filter((x) => x && text.includes(x))
  return normalizeTagPick({ plot: hit('plot'), emotion: hit('emotion'), character: hit('character'), world: hit('world') })
}

/** 让模型按番茄词表选内容标签；结果一定通过 normalizeTagPick 校验 */
export async function suggestFanqieTags(book: Book): Promise<FanqieTagPick> {
  const settings = loadSettings().model
  const concept = book.concept
  const materials = [
    `【书名】${book.title}`,
    `【类型】${book.genre || '未填'}`,
    `【简介】${book.synopsis || '无'}`,
    `【现有标签】${(book.tags || []).join('、') || '无'}`,
    concept ? `【主角】${concept.protagonist}｜【金手指】${concept.goldenFinger}｜【开篇钩子】${concept.hook}` : '',
    `【作品形态】${book.workType === 'short' ? '短故事' : '长篇小说'}`
  ]
    .filter(Boolean)
    .join('\n')

  const groups: ContentTagGroup[] = ['plot', 'character', 'emotion', 'world']
  const system = [
    '你在番茄小说作家后台给作品选「内容标签」，必须严格从给定词表中选，不能自造。',
    `情节最多 ${TAG_LIMITS.plot} 个，人设最多 ${TAG_LIMITS.character} 个，情感最多 ${TAG_LIMITS.emotion} 个，世界观最多 ${TAG_LIMITS.world} 个；每一组都可以少选或不选。`,
    '判断依据：书名、简介、现有标签、主角与金手指，优先选最贴合作品实际内容的。',
    '不要为了凑数而选；没有贴切的就留空数组。',
    '只输出 JSON，不要解释。',
    ...groups.map((g) => `【${TAG_GROUP_LABELS[g]}候选】${NOVEL_TAGS[g].join('、')}`),
    'JSON 结构：' + JSON.stringify({ plot: [], character: [], emotion: [], world: [] })
  ].join('\n')

  try {
    const res = await chat(
      settings,
      [
        { role: 'system', content: system },
        { role: 'user', content: materials }
      ],
      { purpose: 'planner', temperature: 0.2, json: true, timeoutMs: 60000, retries: 2 }
    )
    const raw = extractJson<Partial<FanqieTagPick>>(res.content)
    return normalizeTagPick(raw)
  } catch (err) {
    console.warn('[tags] AI 选标签失败，使用本地兜底', err)
    return guessTagPickLocal(book)
  }
}
