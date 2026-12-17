import { DEFAULT_ACCOUNT_SLOT_ID, PLATFORM_TO_BOT_HANDLE } from './channels.js'
import type { PlatformId } from './types.js'

export const BOT_HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

export const PLATFORM_SHORT_DISPLAY_PREFIX: Readonly<Record<PlatformId, string>> = Object.freeze({
  boss: 'BOSS',
  zhilian: '智联',
  liepin: '猎聘',
  '51job': '51job'
})

/**
 * Compact zero-dependency Chinese surname & given-name Pinyin table (syllable -> Hanzi list).
 * Covers top surnames and high-frequency personal name / HR vocabulary characters (~1,700 Hanzi)
 * with deterministic ASCII output across macOS/Linux/Windows.
 */
const PINYIN_GROUPS: Readonly<Record<string, string>> = Object.freeze({
  a: '阿啊爱安按暗岸案昂傲奥澳',
  ai: '艾哀皑埃挨哎唉爱矮蔼碍隘',
  an: '安氨鞍俺岸按案胺暗黯',
  ang: '昂盎',
  ao: '凹敖熬翱袄傲奥懊澳',
  ba: '八巴芭疤吧拔把坝霸罢爸白百柏摆败拜',
  bai: '白百柏摆败拜佰',
  ban: '班般颁斑搬板版办半伴扮瓣',
  bang: '邦帮榜绑棒傍磅镑',
  bao: '包胞宝保堡饱报抱豹暴爆鲍',
  bei: '杯碑悲卑北贝备背倍辈贝蓓',
  ben: '奔本苯笨',
  beng: '崩绷蹦',
  bi: '逼鼻比笔彼碧壁毕闭必蔽币秘毕弼',
  bian: '边编鞭贬变便遍辨辩卞',
  biao: '标彪表',
  bie: '别憋瘪',
  bin: '宾滨彬斌滨缤殡鬓',
  bing: '冰兵丙秉柄饼并病炳',
  bo: '波玻剥播博搏伯泊柏勃铂箔薄卜',
  bu: '补捕哺不布步部簿卜',
  ca: '擦',
  cai: '猜才材财裁采彩踩菜蔡',
  can: '参餐残蚕惨灿',
  cang: '仓沧苍舱藏',
  cao: '操糙曹槽草',
  ce: '册侧策测',
  ceng: '层曾蹭',
  cha: '叉插查茶察岔差刹',
  chai: '拆柴钗',
  chan: '搀蝉馋产铲阐颤禅',
  chang: '昌倡长肠尝常偿厂场畅唱敞',
  chao: '抄超朝潮巢吵炒',
  che: '车扯彻撤澈',
  chen: '沉陈晨尘臣辰趁衬称宸琛',
  cheng: '撑称城成呈程诚承乘惩澄橙逞秤',
  chi: '吃痴持池迟驰弛尺齿耻赤斥翅炽',
  chong: '充冲虫崇宠重',
  chou: '抽仇绸愁筹酬稠丑臭',
  chu: '出初除厨锄雏楚储础处触畜矗',
  chuan: '川穿传船串喘',
  chuang: '窗床闯创',
  chui: '吹垂锤炊',
  chun: '春纯唇醇蠢淳',
  chuo: '戳绰',
  ci: '词辞慈磁瓷茨此次刺赐',
  cong: '聪葱从丛匆',
  cu: '粗促醋簇',
  cuan: '蹿篡',
  cui: '崔催脆翠粹萃',
  cun: '村存寸',
  cuo: '搓撮错措挫',
  da: '搭达答打大',
  dai: '呆代带待袋贷戴黛',
  dan: '丹单担耽胆旦但诞弹淡蛋氮',
  dang: '当挡党荡档',
  dao: '刀导岛倒捣到悼盗道稻',
  de: '得德的',
  deng: '灯登等邓凳澄',
  di: '低堤滴迪敌笛底抵地弟帝递第缔蒂',
  dian: '颠典点电店垫淀殿甸靛',
  diao: '雕刁叼吊钓调掉',
  die: '爹跌叠蝶谍迭',
  ding: '丁叮盯钉顶鼎定订锭',
  diu: '丢',
  dong: '东冬董懂动栋冻洞',
  dou: '都兜斗抖陡豆逗窦',
  du: '督毒独读堵赌杜肚度渡镀',
  duan: '端短段断锻段',
  dui: '堆队对兑',
  dun: '吨敦蹲盾顿钝遁',
  duo: '多夺朵躲剁堕舵惰',
  e: '鹅蛾额俄峨娥讹恶厄饿遏鄂',
  en: '恩',
  er: '儿而尔耳饵二贰',
  fa: '发乏伐罚阀法珐',
  fan: '帆番翻凡烦繁樊反返犯饭泛范贩梵',
  fang: '方坊芳防妨房仿访纺放',
  fei: '飞非啡菲肥匪诽废沸费肺斐',
  fen: '分纷芬酚吩坟粉奋份忿愤粪',
  feng: '丰风枫封疯峰锋蜂冯逢缝凤奉俸',
  fo: '佛',
  fou: '否',
  fu: '夫肤孵敷扶拂服伏俘浮符福幅辐幅抚甫府斧辅俯父付负妇附赴复副傅富赋腹缚馥',
  ga: '嘎噶',
  gai: '该改盖概钙溉',
  gan: '干甘杆肝柑竿感赶敢赣',
  gang: '刚纲钢缸岗港杠',
  gao: '高膏羔糕搞稿镐告诰',
  ge: '哥歌割鸽阁格革葛隔个各铬',
  gei: '给',
  gen: '根跟',
  geng: '更耕庚耿梗',
  gong: '工公功攻供宫恭躬龚巩拱共贡',
  gou: '勾沟钩狗苟构购够垢',
  gu: '估姑孤辜古谷股骨鼓固故顾雇顾',
  gua: '瓜刮寡挂褂',
  guai: '乖拐怪',
  guan: '关观官冠棺管馆贯惯灌罐',
  guang: '光广逛',
  gui: '归龟规闺硅瑰轨鬼诡桂贵跪',
  gun: '滚棍',
  guo: '郭锅国果裹过',
  ha: '哈',
  hai: '孩海害亥骇',
  han: '酣憨含涵寒韩罕喊汉汗旱悍捍焊憾翰瀚',
  hang: '夯杭航行',
  hao: '毫豪郝好号浩耗皓昊颢',
  he: '呵喝禾合何和河核荷盒贺赫鹤',
  hei: '黑',
  hen: '痕很狠恨',
  heng: '亨横衡恒',
  hong: '轰烘洪红宏鸿虹弘泓',
  hou: '侯喉猴吼后厚候',
  hu: '呼乎忽弧胡壶湖狐葫虎唬互户护沪琥',
  hua: '花华哗滑猾化划画话桦',
  huai: '怀淮槐坏',
  huan: '欢环还缓换唤焕焕患幻焕',
  huang: '荒慌皇黄凰煌晃幌谎',
  hui: '灰挥辉徽恢回茴毁悔汇会讳绘贿惠慧卉',
  hun: '昏婚荤浑魂混',
  huo: '豁活火伙或货获祸霍惑',
  ji: '机鸡肌奇基激积绩迹击圾及吉极级即急疾集辑籍几己挤脊计记纪技际剂季既济继寄寂绩冀骥',
  jia: '加嘉佳家枷夹佳贾甲假价驾架嫁稼',
  jian: '尖奸间坚肩艰兼监笺煎简检剪减捡拣见件建健剑荐践鉴键箭渐舰',
  jiang: '江姜将浆僵疆讲奖桨匠降酱蒋',
  jiao: '交郊娇浇骄胶焦椒礁角脚搅绞矫教较校轿酵叫觉',
  jie: '阶皆接揭街节劫杰洁结捷截竭姐解介戒届界借诫',
  jin: '巾今斤金津筋禁襟仅紧谨锦尽进近晋浸劲烬靳',
  jing: '京经茎惊晶睛精鲸井颈景警净径竞竟敬静境镜靖',
  jiong: '炯窘',
  jiu: '纠究揪九久灸韭酒旧就救舅疚',
  ju: '居拘狙驹菊局桔橘举矩沮聚剧据距锯俱句惧炬具巨飓',
  juan: '捐娟鹃卷倦眷绢',
  jue: '决诀绝觉掘崛爵倔',
  jun: '军均君钧菌俊郡峻骏竣浚',
  ka: '咖喀卡',
  kai: '开揩凯慨楷',
  kan: '刊堪勘坎砍看',
  kang: '康慷糠扛抗亢炕',
  kao: '考烤靠拷',
  ke: '科棵颗柯苛咳壳可渴克刻客课恪',
  ken: '肯垦恳啃',
  keng: '坑吭',
  kong: '空孔恐控',
  kou: '抠口扣寇',
  ku: '枯哭窟苦库裤酷',
  kua: '夸垮挎跨',
  kuai: '块快筷会',
  kuan: '宽款',
  kuang: '筐狂况矿框旷眶',
  kui: '亏盔窥奎魁傀愧溃馈',
  kun: '昆坤捆困',
  kuo: '扩括阔廓',
  la: '拉啦垃腊蜡辣',
  lai: '来莱赖睐',
  lan: '兰拦栏蓝婪澜篮览揽懒缆烂滥',
  lang: '郎狼廊朗浪',
  lao: '捞劳牢老佬姥涝烙酪',
  le: '乐勒了',
  lei: '雷镭垒磊蕾累泪类肋',
  leng: '棱冷愣',
  li: '厘梨狸离莉黎璃漓礼李里理鲤力历厉立丽利励例隶俐荔栗砾笠',
  lian: '连帘怜莲联廉镰脸练炼恋链',
  liang: '良凉梁粮粱两亮谅辆量',
  liao: '辽疗聊僚寥廖了料廖',
  lie: '列裂烈劣猎',
  lin: '邻林临淋琳霖磷凛吝赁蔺',
  ling: '拎玲菱零龄铃伶灵陵凌菱岭领令另',
  liu: '溜刘流留琉硫榴柳六陆',
  long: '龙隆笼聋拢垄陇',
  lou: '楼娄搂篓漏陋',
  lu: '卢芦庐炉颅鲁卤虏路录陆鹿禄露麓鹭',
  luan: '峦孪鸾卵乱',
  lue: '掠略',
  lun: '伦沦仑轮论',
  luo: '罗萝逻锣箩骡螺裸洛落络骆',
  lv: '驴吕侣旅铝屡缕履律虑率绿氯',
  ma: '妈麻马玛码蚂骂吗嘛',
  mai: '埋买迈麦卖脉',
  man: '蛮馒瞒满曼漫慢蔓',
  mang: '忙芒盲茫莽',
  mao: '猫毛矛茅锚卯茂冒贸帽貌',
  me: '么',
  mei: '没枚玫眉梅媒煤霉每美镁妹昧媚魅',
  men: '门闷们',
  meng: '蒙盟萌猛锰孟梦',
  mi: '眯醚迷弥谜米靡密秘蜜觅幂',
  mian: '棉眠绵免勉娩冕面',
  miao: '苗描瞄秒渺藐妙庙',
  mie: '灭蔑',
  min: '民敏皿悯闽闵旻',
  ming: '名明鸣铭冥命',
  miu: '谬',
  mo: '摸摹模膜磨摩魔抹末莫墨默沫漠寞陌',
  mou: '谋某',
  mu: '母亩姆拇木目牧墓幕募慕暮穆',
  na: '拿哪那纳娜钠呐',
  nai: '乃奶耐奈',
  nan: '男南难楠',
  nang: '囊',
  nao: '挠脑恼闹',
  ne: '呢',
  nei: '内',
  nen: '嫩',
  neng: '能',
  ni: '妮尼泥霓拟你逆匿腻溺倪',
  nian: '拈年念捻碾撵',
  niang: '娘酿',
  niao: '鸟尿',
  nie: '捏涅聂孽镊',
  nin: '您',
  ning: '宁凝拧柠泞',
  niu: '牛扭纽钮',
  nong: '农浓脓弄',
  nu: '奴努怒',
  nuan: '暖',
  nue: '虐疟',
  nuo: '挪诺懦糯',
  nv: '女',
  o: '哦',
  ou: '欧殴鸥呕偶藕',
  pa: '趴爬帕怕琶',
  pai: '拍排牌徘派湃',
  pan: '攀潘盘磐判叛盼畔',
  pang: '乓庞旁膀胖',
  pao: '抛刨袍跑泡炮',
  pei: '胚陪培赔裴佩配沛',
  pen: '喷盆',
  peng: '抨烹澎彭蓬棚硼篷膨朋鹏捧碰',
  pi: '批披劈皮疲脾啤琵匹痞屁譬辟僻',
  pian: '篇偏片骗',
  piao: '飘漂瓢票',
  pie: '撇瞥',
  pin: '拼贫频品聘',
  ping: '乒平评凭坪苹屏瓶萍',
  po: '坡泼颇婆破迫魄泊',
  pou: '剖',
  pu: '扑铺仆葡蒲菩朴圃普谱浦瀑曝',
  qi: '七妻栖凄期欺漆戚齐祈祁其奇歧崎骑棋旗企启起岂气弃汽契砌器泣琪琦祺',
  qia: '掐恰洽',
  qian: '千迁签谦牵铅钱钳前潜浅遣欠歉嵌倩茜',
  qiang: '枪腔强墙蔷抢',
  qiao: '敲悄桥乔侨瞧巧翘撬峭俏窍',
  qie: '切茄且怯窃',
  qin: '亲侵钦芹琴禽勤擒寝沁秦',
  qing: '青轻氢倾卿清晴情擎顷请庆磬',
  qiong: '穷琼',
  qiu: '丘邱秋求球酋',
  qu: '区曲驱屈躯趋渠取娶去趣',
  quan: '圈全权泉拳痊醛犬劝券',
  que: '缺瘸却雀确鹊',
  qun: '裙群',
  ran: '然燃冉染',
  rang: '嚷壤攘让',
  rao: '饶扰绕',
  re: '惹热',
  ren: '人仁壬忍认刃任韧',
  reng: '扔仍',
  ri: '日',
  rong: '戎绒荣容溶蓉熔融冗',
  rou: '柔揉肉',
  ru: '如茹儒孺乳辱入褥汝',
  ruan: '软阮',
  rui: '蕊锐瑞睿',
  run: '闰润',
  ruo: '若弱',
  sa: '撒洒萨',
  sai: '塞腮赛',
  san: '三叁伞散',
  sang: '桑嗓丧',
  sao: '搔骚扫嫂',
  se: '色涩瑟',
  sen: '森',
  seng: '僧',
  sha: '杀沙纱砂傻啥煞厦',
  shai: '筛晒',
  shan: '山删杉衫珊闪陕扇善膳缮擅赡单',
  shang: '伤商赏晌上尚',
  shao: '捎烧梢稍勺芍少哨绍邵',
  she: '奢赊蛇舌舍社设射涉摄赦',
  shen: '申伸身深绅参神沈审婶甚肾慎渗',
  sheng: '升生声牲胜甥绳省圣盛剩',
  shi: '师诗狮施湿十石时识实拾食蚀史矢使始驶屎士氏世市示式事侍势视试饰室逝适释嗜誓',
  shou: '收手守首寿受兽售授瘦',
  shu: '书叔殊梳舒疏输蔬熟暑署属蜀鼠薯术束述树竖恕庶数墅漱',
  shua: '刷耍',
  shuai: '衰摔甩帅',
  shuan: '栓拴',
  shuang: '双霜爽',
  shui: '谁水税睡',
  shun: '吮顺瞬舜',
  shuo: '说硕朔烁',
  si: '丝司私思斯撕嘶死四寺似饲肆嗣',
  song: '松耸宋诵送颂',
  sou: '搜艘擞嗽',
  su: '苏酥俗素速宿诉肃塑溯粟',
  suan: '酸蒜算',
  sui: '虽绥隋随髓岁碎穗遂隧',
  sun: '孙损笋',
  suo: '梭唆缩所索琐锁',
  ta: '他她它塌塔踏拓',
  tai: '胎台抬苔太态泰肽',
  tan: '坍贪摊滩坛谈痰谭潭坦毯叹炭探碳',
  tang: '汤唐堂塘棠膛糖躺淌烫趟',
  tao: '涛掏滔逃桃陶淘萄讨套',
  te: '特',
  teng: '疼腾誊藤',
  ti: '梯踢提题蹄体替屉剃涕惕',
  tian: '天添田甜填舔恬',
  tiao: '挑条迢调跳眺',
  tie: '贴铁帖',
  ting: '厅听汀烃廷亭庭停婷挺艇',
  tong: '通同桐铜童彤瞳统桶筒痛',
  tou: '偷头投透',
  tu: '凸秃突图徒涂途屠土吐兔',
  tuan: '湍团',
  tui: '推颓腿退蜕褪',
  tun: '吞屯囤臀',
  tuo: '托拖脱驼陀妥椭拓唾',
  wa: '挖哇蛙洼娃瓦袜',
  wai: '歪外',
  wan: '弯湾丸完玩顽烷挽晚碗婉惋万腕',
  wang: '汪亡王网往枉妄忘旺望',
  wei: '威微危韦违围唯维伟伪尾纬委萎卫未位味畏胃喂慰魏蔚炜玮',
  wen: '温瘟文纹闻蚊稳问紊雯',
  weng: '翁嗡瓮',
  wo: '窝蜗我沃卧握斡',
  wu: '乌污呜巫屋钨无吴吾梧五午伍武侮舞务物误悟雾坞戊',
  xi: '西希昔析溪熙稀锡溪膝习席袭媳洗喜戏系细隙曦茜',
  xia: '瞎虾匣侠峡狭霞辖下吓夏厦',
  xian: '仙先纤掀鲜闲弦贤咸衔嫌显险县现线限宪陷馅羡献腺',
  xiang: '乡相香厢湘箱襄详祥翔享响想向巷项象像橡',
  xiao: '肖消宵萧硝销霄小晓孝效校笑啸',
  xie: '些楔歇协邪胁斜谐携鞋写泄泻卸屑械谢懈蟹',
  xin: '心辛欣薪新芯锌馨信衅鑫',
  xing: '兴星惺猩腥刑行形型醒杏姓幸性',
  xiong: '凶兄匈胸雄熊',
  xiu: '休修羞朽秀绣袖锈嗅',
  xu: '虚需须徐许旭序叙恤绪续蓄酗絮',
  xuan: '宣轩喧玄悬旋选癣炫绚',
  xue: '靴薛学穴雪血',
  xun: '勋熏寻巡旬询循训讯迅逊殉',
  ya: '丫压鸦鸭呀牙芽崖涯哑雅亚讶娅',
  yan: '咽烟淹焉延严言岩沿炎研盐阎颜掩眼演厌彦砚宴艳验谚焰雁燕堰妍琰',
  yang: '央鸯秧扬羊阳杨洋仰养氧痒样漾',
  yao: '邀腰妖尧姚窑谣摇遥咬舀药要耀曜',
  ye: '椰噎爷耶也冶野业叶页夜液腋',
  yi: '一伊衣医依仪夷宜姨移遗疑彝乙已以倚椅蚁义亿忆艺议亦异役抑译易疫益谊意毅翼溢逸怡奕熠翊',
  yin: '因阴音茵荫银淫寅尹引隐印饮荫',
  ying: '应英婴樱鹰迎盈荧莹萤营蝇赢影映硬颖瑛',
  yo: '哟',
  yong: '拥庸佣雍永咏泳勇涌用',
  you: '优忧幽悠尤由邮犹油游友有酉又右幼佑诱釉',
  yu: '迂淤于予余鱼娱渔愉愚榆虞舆宇羽雨语屿禹玉驭育郁狱浴预域欲喻寓御裕遇愈誉煜昱钰',
  yuan: '冤渊元园员原圆袁援缘源远苑怨院愿',
  yue: '约月岳悦阅跃越粤',
  yun: '晕云匀耘允陨运蕴酝韵筠',
  za: '扎砸杂',
  zai: '灾栽宰载再在仔',
  zan: '咱攒暂赞',
  zang: '赃脏葬藏',
  zao: '遭糟凿早枣澡藻灶皂造噪燥躁',
  ze: '则责择泽',
  zei: '贼',
  zen: '怎',
  zeng: '增憎曾赠',
  zha: '渣扎札轧闸眨炸榨乍诈栅',
  zhai: '斋摘宅窄债寨',
  zhan: '沾毡粘詹瞻斩展盏崭占战站栈绽湛',
  zhang: '张章彰樟长掌丈仗帐账胀障瘴',
  zhao: '招昭朝找沼召兆赵照罩肇',
  zhe: '遮折哲蛰辙者锗这浙蔗',
  zhen: '针侦珍真砧甄臻诊枕疹阵振镇震帧',
  zheng: '争征挣睁蒸正证郑政症整',
  zhi: '之支汁芝枝知织肢脂蜘执直侄值职植殖止只旨址纸指趾至志制治质致秩掷智滞置稚',
  zhong: '中忠终钟衷肿种仲众重',
  zhou: '州舟周洲粥轴肘帚咒宙昼皱骤',
  zhu: '朱珠株诸猪蛛竹逐烛主煮嘱住助注贮驻柱祝著铸筑',
  zhua: '抓爪',
  zhuai: '拽',
  zhuan: '专砖转赚撰篆',
  zhuang: '装庄桩妆壮状撞',
  zhui: '追锥坠缀赘',
  zhun: '准谆',
  zhuo: '卓桌捉拙着灼浊酌琢啄',
  zi: '资姿滋咨紫仔籽子自字渍梓',
  zong: '宗综棕踪总纵',
  zou: '邹走奏揍',
  zu: '租足卒族阻组祖诅',
  zuan: '钻纂',
  zui: '嘴最罪醉',
  zun: '尊遵',
  zuo: '作昨左佐坐座做凿'
})

const HANZI_TO_PINYIN = new Map<string, string>()
for (const [syllable, chars] of Object.entries(PINYIN_GROUPS)) {
  for (const ch of chars) {
    if (!HANZI_TO_PINYIN.has(ch)) {
      HANZI_TO_PINYIN.set(ch, syllable)
    }
  }
}

const GENERIC_SLOT_LABEL_RE =
  /^(?:default|primary|main|slot[-_\s]*\d*|主账号|主号|默认|默认账号|副号\s*\d*|副账号\s*\d*|账号\s*\d*|boss|zhilian|liepin|job51|51job)$/i

export function isGenericSlotLabel(raw: string | null | undefined): boolean {
  const clean = (raw ?? '').trim()
  if (!clean) return true
  return GENERIC_SLOT_LABEL_RE.test(clean)
}

/**
 * Converts a Chinese/ASCII personal name or label into a deterministic lowercase ASCII slug
 * (`[a-z0-9-]`), returning `''` when no meaningful ASCII/pinyin tokens can be derived.
 */
export function toPinyinSlug(raw: string | null | undefined): string {
  const clean = (raw ?? '').trim()
  if (!clean) return ''

  let out = ''
  let prevWasHanzi = false
  let prevWasAscii = false
  let hasUnmappedHanzi = false

  for (const ch of clean) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      if (prevWasHanzi && out.length > 0 && !out.endsWith('-')) {
        out += '-'
      }
      out += ch.toLowerCase()
      prevWasAscii = true
      prevWasHanzi = false
      continue
    }

    const mapped = HANZI_TO_PINYIN.get(ch)
    if (mapped) {
      if (prevWasAscii && out.length > 0 && !out.endsWith('-')) {
        out += '-'
      }
      out += mapped
      prevWasHanzi = true
      prevWasAscii = false
      continue
    }

    // Track unmapped CJK ideographs so partial rare names fall back cleanly if too short
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) {
      hasUnmappedHanzi = true
      prevWasHanzi = false
      prevWasAscii = false
      continue
    }

    if (out.length > 0 && !out.endsWith('-')) {
      out += '-'
    }
    prevWasHanzi = false
    prevWasAscii = false
  }

  const normalized = out.replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  if (!normalized) return ''
  // If an all-CJK name had unmapped rare Hanzi and yielded < 2 ASCII chars, treat as unmappable
  if (hasUnmappedHanzi && normalized.length < 2) {
    return ''
  }
  return normalized
}

export function extractSlotOrdinal(accountId: string, fallbackOrdinal = 2): number {
  if (accountId === DEFAULT_ACCOUNT_SLOT_ID) return 1
  const match = /(\d+)$/.exec(accountId.trim())
  if (match) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed) && parsed >= 2) {
      return Math.trunc(parsed)
    }
  }
  return Math.max(2, Math.trunc(fallbackOrdinal))
}

function clampHandleLength(base: string, suffix = ''): string {
  const maxBase = Math.max(1, 32 - suffix.length)
  const trimmedBase = base.slice(0, maxBase).replace(/-+$/g, '')
  const combined = `${trimmedBase || 'bot'}${suffix}`.slice(0, 32).replace(/-+$/g, '')
  return combined
}

export interface GenerateDedicatedBotHandleInput {
  platform: PlatformId
  accountId: string
  accountName?: string | null
  label?: string | null
  ordinal?: number
  occupiedHandles?: ReadonlySet<string>
}

/**
 * Generates a DSH & Mobile compatible handle (`/^[a-z0-9][a-z0-9-]{0,31}$/`):
 * - Primary (`default`) slot ALWAYS keeps canonical handle (`boss` / `zhilian` / `liepin` / `job51`).
 * - Secondary slots prefer `${prefix}-${pinyinSlug}` (e.g. `李敏` -> `boss-limin`), falling back
 *   to `${prefix}-${ordinal}` (e.g. `boss-2`), with deterministic `-2`/`-3` collision resolution
 *   against active, parked, and retired handles.
 */
export function generateDedicatedBotHandle(input: GenerateDedicatedBotHandleInput): string {
  const prefix = PLATFORM_TO_BOT_HANDLE[input.platform]
  if (input.accountId === DEFAULT_ACCOUNT_SLOT_ID) {
    return prefix
  }

  const occupied = new Set<string>(
    [...(input.occupiedHandles ?? [])].map((h) => h.trim().replace(/^@+/, '').toLowerCase())
  )
  const ordinal = extractSlotOrdinal(input.accountId, input.ordinal ?? 2)

  const candidatesSource = [input.accountName, input.label]
  let slug = ''
  for (const raw of candidatesSource) {
    if (!raw || isGenericSlotLabel(raw)) continue
    const derived = toPinyinSlug(raw)
    if (derived.length >= 2) {
      slug = derived
      break
    }
  }

  const baseHandle = slug
    ? clampHandleLength(`${prefix}-${slug}`)
    : clampHandleLength(`${prefix}-${ordinal}`)

  if (BOT_HANDLE_PATTERN.test(baseHandle) && !occupied.has(baseHandle)) {
    return baseHandle
  }

  for (let n = 2; n <= 999; n += 1) {
    const candidate = clampHandleLength(baseHandle, `-${n}`)
    if (BOT_HANDLE_PATTERN.test(candidate) && !occupied.has(candidate)) {
      return candidate
    }
  }

  // Last-resort deterministic fallback
  const fallback = clampHandleLength(`${prefix}-${ordinal}`, `-${Date.now().toString(36).slice(-4)}`)
  return BOT_HANDLE_PATTERN.test(fallback) ? fallback : `${prefix}-${ordinal}`
}

export interface FormatDedicatedBotDisplayNameInput {
  platform: PlatformId
  accountId: string
  accountName?: string | null
  label?: string | null
  labelCustomized?: boolean
  ordinal?: number
  totalSlotsOnPlatform: number
  existingDisplayNames?: ReadonlySet<string>
  existingPrimaryName?: string | null
}

/**
 * Computes human-readable dedicated bot display name:
 * - Single-account primary (`totalSlotsOnPlatform <= 1 && default`): preserves existing primary name (0 disruption).
 * - Multi-account primary (`totalSlotsOnPlatform >= 2 && default`): `BOSS·陈帆` (real name > custom label > `主号`).
 * - Secondary slot: `BOSS·李敏` (real name > user label > `副号2`), with `#2` / custom-label homonym disambiguation.
 */
export function formatDedicatedBotDisplayName(input: FormatDedicatedBotDisplayNameInput): string {
  const prefix = PLATFORM_SHORT_DISPLAY_PREFIX[input.platform]
  const cleanAccountName = (input.accountName ?? '').trim()
  const cleanLabel = (input.label ?? '').trim()
  const ordinal = extractSlotOrdinal(input.accountId, input.ordinal ?? 2)

  if (input.accountId === DEFAULT_ACCOUNT_SLOT_ID) {
    if (input.totalSlotsOnPlatform <= 1) {
      const preserved = (input.existingPrimaryName ?? '').trim()
      if (preserved) return preserved
      return `${prefix}专员`
    }
    const core =
      cleanAccountName ||
      (cleanLabel && !isGenericSlotLabel(cleanLabel) ? cleanLabel : '主号')
    return disambiguateDisplayName(`${prefix}·${core}`, cleanLabel, cleanAccountName, input.existingDisplayNames)
  }

  const core =
    cleanAccountName ||
    (cleanLabel && cleanLabel !== input.accountId ? cleanLabel : `副号${ordinal}`)
  return disambiguateDisplayName(`${prefix}·${core}`, cleanLabel, cleanAccountName, input.existingDisplayNames)
}

function disambiguateDisplayName(
  baseName: string,
  cleanLabel: string,
  cleanAccountName: string,
  existingDisplayNames?: ReadonlySet<string>
): string {
  if (!existingDisplayNames || !existingDisplayNames.has(baseName)) {
    return baseName
  }
  if (
    cleanAccountName &&
    cleanLabel &&
    cleanLabel !== cleanAccountName &&
    !isGenericSlotLabel(cleanLabel)
  ) {
    const withLabel = `${baseName}（${cleanLabel}）`
    if (!existingDisplayNames.has(withLabel)) {
      return withLabel
    }
  }
  for (let n = 2; n <= 99; n += 1) {
    const numbered = `${baseName} #${n}`
    if (!existingDisplayNames.has(numbered)) {
      return numbered
    }
  }
  return baseName
}

export function previewDedicatedBotIdentity(input: {
  platform: PlatformId
  nextOrdinal: number
  label?: string | null
  occupiedHandles?: ReadonlySet<string>
  existingDisplayNames?: ReadonlySet<string>
}): { name: string; handle: string } {
  const accountId = `slot-${Math.max(2, Math.trunc(input.nextOrdinal))}`
  const cleanLabel = (input.label ?? '').trim()
  const name = formatDedicatedBotDisplayName({
    platform: input.platform,
    accountId,
    label: cleanLabel || undefined,
    ordinal: input.nextOrdinal,
    totalSlotsOnPlatform: Math.max(2, Math.trunc(input.nextOrdinal)),
    existingDisplayNames: input.existingDisplayNames
  })
  const handle = generateDedicatedBotHandle({
    platform: input.platform,
    accountId,
    label: cleanLabel || undefined,
    ordinal: input.nextOrdinal,
    occupiedHandles: input.occupiedHandles
  })
  return { name, handle }
}
