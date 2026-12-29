// ignore: unused_import
import 'package:intl/intl.dart' as intl;

import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Chinese (`zh`).
class AppLocalizationsZh extends AppLocalizations {
  AppLocalizationsZh([String locale = 'zh']) : super(locale);

  @override
  String get appTitle => 'DSH Bots';

  @override
  String get tabChat => '聊天';

  @override
  String get tabWaiting => '待处理';

  @override
  String get tabBoard => '看板';

  @override
  String get tabMore => '更多';

  @override
  String get comingSoon => '后面的版本再做。';

  @override
  String get computers => '电脑';

  @override
  String get addComputer => '添加电脑';

  @override
  String get noComputers => '还没有电脑。添加装了 Bots、运行着 DeepSeek Harness 的那台电脑。';

  @override
  String get addViaSsh => '通过 SSH';

  @override
  String get addViaSshHint =>
      '电脑开了远程登录（SSH），手机连得到它：在同一个 Tailscale 网络、同一个 Wi‑Fi，或者有公网地址。';

  @override
  String get addViaTailscale => 'Tailscale 直连';

  @override
  String get addViaTailscaleHint => '扫 Bots 面板 设置 → 手机 里的二维码。';

  @override
  String get inUse => '正在使用';

  @override
  String get useComputer => '使用';

  @override
  String get remove => '删除';

  @override
  String removeComputerConfirm(String name) {
    return '从这台手机删掉「$name」？手机上为它存的密钥和 token 也一起删除。';
  }

  @override
  String get cancel => '取消';

  @override
  String get computerName => '名称';

  @override
  String get computerNameHint => '家里的 Mac mini';

  @override
  String get sshHost => '地址';

  @override
  String get sshHostHint => '100.x.y.z、mac.local 或域名';

  @override
  String get sshPort => 'SSH 端口';

  @override
  String get sshUser => '用户名';

  @override
  String get authMethod => '登录方式';

  @override
  String get authGenerated => '手机生成的密钥';

  @override
  String get authImported => '导入私钥';

  @override
  String get authPassword => '密码';

  @override
  String get authRestrictedNote =>
      '推荐用手机生成的密钥：它只能连 Bots 的手机端口。用密码或你自己的私钥，能做你这个账户能做的任何事。';

  @override
  String get generatedKeyTitle => '让这台手机连进来';

  @override
  String get generatedKeyCommand => '用上面那个用户，在电脑的终端里运行：';

  @override
  String get generatedKeyLine => '或者把这一行加进 ~/.ssh/authorized_keys：';

  @override
  String get copy => '复制';

  @override
  String get copied => '已复制';

  @override
  String get privateKey => '私钥';

  @override
  String get passphrase => '私钥密码（没有就留空）';

  @override
  String get password => '密码';

  @override
  String get advanced => '高级';

  @override
  String get dataFolder => 'Harness 数据目录';

  @override
  String get dataFolderHelp => '相对于主目录。只有 Harness 设了 DSH_HOME 才需要改。';

  @override
  String get phonePort => '手机端口';

  @override
  String get phonePortHelp => '面板 设置 → 手机 里的端口，没改过就是 7878。';

  @override
  String get fieldRequired => '这一项要填';

  @override
  String get fieldBadPort => '端口是 1 到 65535 之间的数字';

  @override
  String get fieldBadFolder => '只能用字母、数字和 . _ - / ~';

  @override
  String get fieldBadKey => '这不是能读取的私钥';

  @override
  String get connectAndSave => '连接并保存';

  @override
  String get connecting => '正在连接…';

  @override
  String get pairTitle => 'Tailscale 配对';

  @override
  String get scanCode => '把相机对准面板上的二维码';

  @override
  String get pasteLink => '或者粘贴链接';

  @override
  String get phoneName => '这台手机的名字';

  @override
  String get phoneNameHelp => '显示在面板的手机列表里';

  @override
  String get pair => '配对';

  @override
  String get badLink => '这不是 DSH Bots 的配对链接。';

  @override
  String get pairExpired => '配对码过期了（5 分钟内有效），在面板上重新生成一个。';

  @override
  String get pairInvalid => '配对码不对，可能已经用过了。在面板上重新生成一个。';

  @override
  String get pairTooMany => '试的次数太多了。等一分钟，再生成新的配对码。';

  @override
  String get cameraUnavailable => '用不了相机。改为粘贴链接，或者在系统设置里允许使用相机。';

  @override
  String errSshUnreachable(String host, String port) {
    return '连不上 $host:$port 的 SSH。电脑开着吗？手机连得到它吗（Tailscale 开着、在同一个网络）？';
  }

  @override
  String get errSshAuth =>
      '电脑拒绝了登录：用户名、密码或密钥不对，或者密钥那一行还没加进 ~/.ssh/authorized_keys。';

  @override
  String errHostKeyChanged(String old, String now) {
    return '这台电脑的 SSH 指纹变了（原来是 $old，现在是 $now）。如果你重装过系统或换了电脑，删掉它再重新添加；否则可能有别的机器在冒充它，先别连。';
  }

  @override
  String errNoDiscovery(String path) {
    return '电脑上没有 $path。可能 Harness 没开，或者 Bots 早于 0.24。';
  }

  @override
  String get errPhoneOff => '这台电脑在面板 设置 → 手机 里关掉了「经 SSH 连接」。打开它再试。';

  @override
  String errPortRefused(String port) {
    return '电脑上的手机端口 127.0.0.1:$port 没有响应。Harness 可能刚退出，打开它再试。';
  }

  @override
  String errForwardProhibited(String port) {
    return '这把密钥只允许连 127.0.0.1:$port，电脑上的手机端口不是这个（被占用或改过），到面板 设置 → 手机 里看。';
  }

  @override
  String get errUnauthorizedSsh => '电脑不认这个 token，Harness 可能刚重启过。再连一次。';

  @override
  String get errUnauthorizedDevice => '这台手机已在面板里被移除，请重新配对。';

  @override
  String get errForbidden => '电脑拒绝了这个请求：看起来像浏览器发的，或者地址不对。';

  @override
  String errBotsTooOld(String have, String need) {
    return '电脑上的 Bots 太旧（手机接口版本 $have，这个 App 需要 $need），请在 Harness 里把 Bots 更新到最新版。';
  }

  @override
  String errTailscaleUnreachable(String host, String port) {
    return '连不上 $host:$port。手机上的 Tailscale 开着吗？面板 设置 → 手机 里打开 Tailscale 直连了吗？';
  }

  @override
  String get errDropped => '连接断了。';

  @override
  String errOther(String detail) {
    return '出错了：$detail';
  }

  @override
  String get retry => '重试';

  @override
  String get dispatcher => '调度者';

  @override
  String get otherBots => '其他';

  @override
  String get teamLead => '负责人';

  @override
  String get statusRunning => '工作中';

  @override
  String get statusIdle => '空闲';

  @override
  String get statusOffline => '离线';

  @override
  String askingBadge(int n) {
    return '$n 个问题等你回答';
  }

  @override
  String get noBots => '还没有 Bot。';

  @override
  String get avatarDrawing => '正在画新头像…';

  @override
  String botsVersion(String version, String computer) {
    return '$computer 上的 Bots $version';
  }

  @override
  String get actThinking => '思考中';

  @override
  String get actWriting => '正在写回复';

  @override
  String actRun(String detail) {
    return '运行 $detail';
  }

  @override
  String get actRunBare => '运行命令';

  @override
  String actRead(String detail) {
    return '读取 $detail';
  }

  @override
  String get actReadBare => '读取文件';

  @override
  String actEdit(String detail) {
    return '修改 $detail';
  }

  @override
  String get actEditBare => '修改文件';

  @override
  String actWrite(String detail) {
    return '写入 $detail';
  }

  @override
  String get actWriteBare => '写文件';

  @override
  String actFind(String detail) {
    return '查找 $detail';
  }

  @override
  String get actFindBare => '查找文件';

  @override
  String actSearch(String detail) {
    return '搜索“$detail”';
  }

  @override
  String get actSearchBare => '联网搜索';

  @override
  String actFetch(String detail) {
    return '阅读 $detail';
  }

  @override
  String get actFetchBare => '阅读网页';

  @override
  String actDelegate(String detail) {
    return '把工作交给 $detail';
  }

  @override
  String actFollowup(String detail) {
    return '给任务 $detail 发消息';
  }

  @override
  String get actReport => '汇报进展';

  @override
  String get actAsk => '在问你';

  @override
  String get actDraw => '画图中';

  @override
  String actHelper(String detail) {
    return '助手：$detail';
  }

  @override
  String get actHelperBare => '让助手帮忙';

  @override
  String actSkill(String detail) {
    return '使用技能 $detail';
  }

  @override
  String get actSkillBare => '加载技能';

  @override
  String actMemory(String detail) {
    return '搜索记忆“$detail”';
  }

  @override
  String get actMemoryBare => '搜索记忆';

  @override
  String get actRemember => '更新记忆';

  @override
  String get actReply => '回复聊天';

  @override
  String actRecall(String detail) {
    return '查阅 $detail';
  }

  @override
  String get actRecallBare => '查阅记录';

  @override
  String get actTeam => '调整团队';

  @override
  String get actSchedule => '安排定时任务';

  @override
  String get actPlan => '更新计划';

  @override
  String get actJob => '查看后台任务';

  @override
  String get actOffice => '处理文档';

  @override
  String actTool(String detail) {
    return '使用 $detail';
  }

  @override
  String appVersion(String version) {
    return 'App 版本 $version';
  }

  @override
  String get edit => '编辑';

  @override
  String get saveAnyway => '仍然保存';

  @override
  String pairWith(String name, String address) {
    return '和 $address 上的「$name」配对';
  }

  @override
  String get newComputer => '添加电脑';

  @override
  String get editComputer => '编辑电脑';

  @override
  String get you => '你';

  @override
  String get scheduler => '定时任务';

  @override
  String get today => '今天';

  @override
  String toName(String name) {
    return '发给 $name';
  }

  @override
  String get showMore => '展开';

  @override
  String get showLess => '收起';

  @override
  String get loading => '加载中…';

  @override
  String get chatFailed => '聊天记录没有读到。';

  @override
  String chatEmptyTitle(String name) {
    return '和 $name 打个招呼';
  }

  @override
  String get chatEmptyBody => '你发的消息会进入这个 Bot 自己的会话，它会用自己的人设、技能和应用来处理。';

  @override
  String get suggestP1 => '这是我这周要推进的事，帮我排个计划，并分派给大家。';

  @override
  String get suggestP2 => '问一下每个人的进展，给我一份简短汇总。';

  @override
  String get suggestP3 => '要帮上忙，你需要了解我业务的哪些情况？';

  @override
  String get suggestB1 => '介绍一下你自己：你能帮我做什么？需要我提供什么？';

  @override
  String get suggestB2 => '看看你手上有什么事，建议今天先做哪一件。';

  @override
  String get suggestB3 => '告诉我你的技能和应用哪些已经可用，哪些还需要配置。';

  @override
  String get workingPlain => '工作中…';

  @override
  String liveTotal(int n, String time) {
    return '第 $n 步 · 已用 $time';
  }

  @override
  String elapsedS(int s) {
    return '$s 秒';
  }

  @override
  String elapsedM(int m, String s) {
    return '$m 分 $s 秒';
  }

  @override
  String elapsedH(int h, String m) {
    return '$h 小时 $m 分';
  }

  @override
  String get justNow => '刚刚';

  @override
  String agoMin(int n) {
    return '$n 分钟前';
  }

  @override
  String agoHour(int n) {
    return '$n 小时前';
  }

  @override
  String agoDay(int n) {
    return '$n 天前';
  }

  @override
  String composer(String handle) {
    return '给 @$handle 发消息';
  }

  @override
  String get replyAction => '回复';

  @override
  String replyingTo(String name) {
    return '回复 $name';
  }

  @override
  String get cancelReply => '取消回复';

  @override
  String get threadWord => '讨论串';

  @override
  String get threadReplyOne => '1 条回复';

  @override
  String threadReplies(int n) {
    return '$n 条回复';
  }

  @override
  String threadUnread(int n) {
    return '$n 条新回复';
  }

  @override
  String get threadEmpty => '还没有回复。在这里回复会引用这条消息';

  @override
  String quoteWho(String name) {
    return '$name：';
  }

  @override
  String get threadComposer => '在讨论串里回复';

  @override
  String get threadRunning => '正在回复…';

  @override
  String get openThread => '打开讨论串';

  @override
  String get movedIn => '归入此讨论串';

  @override
  String get msgPending => '排队中';

  @override
  String get msgFailed => '发送失败';

  @override
  String get resend => '重发';

  @override
  String get sendFailed => '消息没有发出去。';

  @override
  String get actionFailed => '操作没有成功。';

  @override
  String get listSep => '、';

  @override
  String viaChannel(String app, String who) {
    return '$app · $who';
  }

  @override
  String notSentChats(String chats) {
    return '没有发到任何聊天：这一轮涉及多个聊天（$chats）。';
  }

  @override
  String get deliveredNotSent => '未发送到话题';

  @override
  String get openTask => '打开任务';

  @override
  String get addedToTask => '补充';

  @override
  String get scheduled => '定时';

  @override
  String get newTopic => '新话题';

  @override
  String newTopicDone(String name) {
    return '$name 开始了新话题';
  }

  @override
  String topicDivider(String reason) {
    return '新话题 · $reason';
  }

  @override
  String get topicReasonManual => '你开启的';

  @override
  String get topicReasonIdle => '闲置后自动开启';

  @override
  String get topicReasonContext => '对话太长自动开启';

  @override
  String get feishu => '飞书';

  @override
  String get deliveredSave => '下载';

  @override
  String get deliveredShareHint => '点击下载并分享';

  @override
  String get deliveredGone => '文件已不在原处（被移动或删除）';

  @override
  String get deliveredSaveFailed => '下载失败';

  @override
  String get downloading => '下载中…';

  @override
  String get copyText => '复制文字';

  @override
  String imageOf(int n, int count) {
    return '第 $n 张，共 $count 张';
  }

  @override
  String get attachPhotos => '照片';

  @override
  String get attachCamera => '拍照';

  @override
  String get attachFile => '引用文件';

  @override
  String get attachFileHint => '电脑上的文件，按路径引用';

  @override
  String get imageFailed => '图片没能保存';

  @override
  String get imageUnsupported => '只能发送 PNG、JPEG、WebP、GIF 图片';

  @override
  String get uploading => '上传中…';

  @override
  String get tooManyImages => '一条消息最多 10 张图片';

  @override
  String get tooManyFiles => '一条消息最多引用 10 个文件';

  @override
  String get photosDenied => 'DSH Bots 没有照片权限，到系统设置里打开。';

  @override
  String get cameraDenied => 'DSH Bots 没有相机权限，到系统设置里打开。';

  @override
  String get filePickerSearch => '按文件名搜索，或粘贴完整路径';

  @override
  String filePickerIn(String dir) {
    return '$dir 里的文件';
  }

  @override
  String get filePickerEmpty => '没有匹配的文件';

  @override
  String get filePickerMore => '还有更多匹配的文件，多输入几个字缩小范围';

  @override
  String get filePickerFailed => '读取文件列表失败';

  @override
  String get send => '发送';

  @override
  String get removeAttachment => '移除';

  @override
  String askTitle(String name) {
    return '$name 在问你';
  }

  @override
  String askNativeTitle(String name) {
    return '$name 在对话里等你决定';
  }

  @override
  String get askNativeHint => '这一项请在对话里回答。';

  @override
  String askApprovalTitle(String name) {
    return '$name 在等你批准';
  }

  @override
  String askApprovalTool(String tool) {
    return '工具：$tool';
  }

  @override
  String get askApprovalHint => '允许只放行这一次调用。也可以在对话里决定。';

  @override
  String get approvalAllowOnce => '允许一次';

  @override
  String get approvalReject => '拒绝';

  @override
  String askContinued(String name) {
    return '$name 先去做别的了，你的回答仍会送到。';
  }

  @override
  String get askMulti => '可多选';

  @override
  String get askOtherPlaceholder => '或者输入你自己的回答';

  @override
  String get askFreePlaceholder => '输入你的回答';

  @override
  String get askSubmit => '提交';

  @override
  String get askFailed => '回答没有发出去。';

  @override
  String askForTask(String title) {
    return '任务：$title';
  }

  @override
  String get needsYouEmpty => '没有要你处理的事。';

  @override
  String get asksSection => '提问与批准';

  @override
  String get tasksNeeds => '需要你处理的任务';

  @override
  String get stageQuestion => '等你回答';

  @override
  String get stageFailed => '失败';

  @override
  String get stageStalled => '卡住了';

  @override
  String get stageQueued => '排队中';

  @override
  String get stageWorking => '进行中';

  @override
  String get stageDone => '已完成';

  @override
  String get stageStopped => '已停止';

  @override
  String get reportProgress => '进展';

  @override
  String get reportDone => '完成';

  @override
  String get reportBlocked => '受阻';

  @override
  String get reportQuestion => '提问';

  @override
  String get askingChip => '在问你';

  @override
  String get approvalChip => '等你批准';

  @override
  String get askedByYou => '你发起';

  @override
  String askedBy(String name) {
    return '$name 发起';
  }

  @override
  String get untitledTask => '未命名任务';

  @override
  String get taskRetry => '重试';

  @override
  String get taskClose => '标为完成';

  @override
  String get taskStop => '停止';

  @override
  String get taskDidStop => '任务已停止。';

  @override
  String get taskDidRetry => '任务已重新开始。';

  @override
  String get taskDidClose => '任务已标为完成。';

  @override
  String taskStopTitle(String title) {
    return '停止“$title”？';
  }

  @override
  String taskStopBody(String name) {
    return '$name 会马上停下这件事，之后可以重试。';
  }

  @override
  String taskCloseTitle(String title) {
    return '把“$title”标为完成？';
  }

  @override
  String taskCloseBody(String name) {
    return '$name 会停下这件事，任务算作完成。';
  }

  @override
  String taskStarted(String when) {
    return '$when开始';
  }

  @override
  String get taskReports => '汇报';

  @override
  String taskNoReports(String name) {
    return '还没有汇报。$name 完成、卡住或有问题时会汇报。';
  }

  @override
  String get taskAsked => '交代的内容';

  @override
  String get taskMissing => '这个任务不可用，可能已经归档。';

  @override
  String get taskArchived => '这个任务已归档。它所在聊天里的新消息会交给调度者。';

  @override
  String get taskMessagePlaceholder => '补充点什么…';

  @override
  String taskAnswerPlaceholder(String name) {
    return '回答 $name…';
  }

  @override
  String taskMessageSent(String name) {
    return '已发给 $name。';
  }

  @override
  String get taskTitle => '任务';

  @override
  String get more => '更多';

  @override
  String get notifications => '通知';

  @override
  String get pushReceive => '接收这台电脑的通知';

  @override
  String get pushKindAsks => '提问与审批';

  @override
  String get pushKindTasks => '失败或卡住的任务';

  @override
  String get pushKindMessages => 'bot 给你的回复';

  @override
  String get pushKindsHint => '你在电脑前时不会推送。通知内容在电脑上加密，只有这台手机能解开。';

  @override
  String get pushOn => '已开启';

  @override
  String get pushOff => '已关闭';

  @override
  String get pushLater => '下次连上这台电脑时开启';

  @override
  String get pushPermission => '系统设置里关掉了 DSH Bots 的通知';

  @override
  String get pushOpenSettings => '打开设置';

  @override
  String get pushToken => '这台手机没拿到推送令牌。检查一下网络，下次连接时会再试。';

  @override
  String get pushRelay => '连不上推送中转，下次连接时再试';

  @override
  String get pushComputer => '电脑没有接受这台手机的订阅，下次连接时再试';

  @override
  String get pushUnsupported => '这台电脑上的 Bots 插件还没有通知功能，请升级到 0.24 或更新的版本';

  @override
  String get pushError => '出了点问题，下次连接时再试';

  @override
  String get pushTest => '发一条测试通知';

  @override
  String get pushTestSent => '已发出，几秒内应该能收到。';

  @override
  String get pushTestFailed => '电脑没能发出去';

  @override
  String get needs => '需求';

  @override
  String get needsYou => '等你处理';

  @override
  String get needsWorking => '进行中';

  @override
  String get needsWorkingEmpty => '没有进行中的事。';

  @override
  String get needsDone => '已完成';

  @override
  String get needsDoneEmpty => '还没有交付的事。';

  @override
  String needsShowStopped(int n) {
    return '显示已取消的（$n）';
  }

  @override
  String get needsHideStopped => '收起已取消的';

  @override
  String get needsEmptyTitle => '还没有需求';

  @override
  String get needsEmptyBody =>
      '点「新建卡片」，或在聊天里交给调度者一件事，它就会作为一张卡出现在这里，写清要什么、团队做到了哪一步。';

  @override
  String get needsUnavailable => '没能加载需求。';

  @override
  String needsWeek(int done, int n, int waiting, int working) {
    return '本周 $n 个需求 · 完成 $done · 进行中 $working · 等你 $waiting';
  }

  @override
  String get needsAllTasks => '全部任务';

  @override
  String get needStatusWaiting => '等你处理';

  @override
  String get needStatusWorking => '进行中';

  @override
  String get needStatusFailed => '没做成';

  @override
  String get needStatusDone => '已完成';

  @override
  String get needStatusStopped => '已取消';

  @override
  String get needStatusTodo => '待办';

  @override
  String needWorkingOf(int done, int total) {
    return '完成 $done/$total';
  }

  @override
  String needSomeFailed(int n) {
    return '其中 $n 项没做成';
  }

  @override
  String needSomeStalled(int n) {
    return '其中 $n 项卡住了';
  }

  @override
  String needDelivered(String when) {
    return '$when交付';
  }

  @override
  String needAsked(String when) {
    return '$when提出';
  }

  @override
  String get allNeeds => '全部需求';

  @override
  String get needMissing => '这个需求不可用。';

  @override
  String get needYourWords => '你的原话';

  @override
  String get needAutoHint => '标题取自你的原话，调度者没有另外转述。';

  @override
  String get needResults => '交付的结果';

  @override
  String get needNoResults => '还没有交付。';

  @override
  String get cardNoTasks => '还没有任务。';

  @override
  String needTasks(int n) {
    return '背后的任务（$n）';
  }

  @override
  String needQuestion(String name) {
    return '$name 在问：';
  }

  @override
  String get needAnswer => '去回答';

  @override
  String get needRename => '改标题';

  @override
  String get needRenamed => '标题已更新。';

  @override
  String get needTitleLabel => '标题';

  @override
  String get needDrop => '不用做了';

  @override
  String needDropTitle(String title) {
    return '不做「$title」了？';
  }

  @override
  String get needDropBody => '它下面还没完成的任务会停下，这件事算作已取消。';

  @override
  String get needDropped => '已取消。';

  @override
  String get boardTodo => '待办';

  @override
  String get allProjects => '全部';

  @override
  String get noProject => '不归属项目';

  @override
  String get newCard => '新建卡片';

  @override
  String get cardTitle => '标题';

  @override
  String get cardTitlePlaceholder => '一句话说清楚要什么';

  @override
  String get cardDescription => '描述';

  @override
  String get cardDescriptionHint => '细节、链接、做到什么程度算完成。接手的 bot 会全部读到。';

  @override
  String get cardAttachments => '图片和文件';

  @override
  String get cardDescriptionPlaceholder => '可选';

  @override
  String get cardNoDescription => '没有描述。';

  @override
  String get cardProject => '项目';

  @override
  String get cardAssignee => '交给谁';

  @override
  String cardToDispatcher(String name) {
    return '$name（由调度者分派）';
  }

  @override
  String get cardDispatcherHint =>
      '调度者会在它的聊天里收到这张卡，再分派给合适的同事；回复显示在聊天里，也显示在卡片上。';

  @override
  String get cardDirectHint => '直接作为任务交给这个 bot。它的回复显示在调度者的聊天里，也显示在卡片上。';

  @override
  String get cardLater => '放进待办';

  @override
  String get cardStart => '开始';

  @override
  String get cardStarted => '已开始。';

  @override
  String get cardFiled => '已放进待办。';

  @override
  String cardNotStarted(String reason) {
    return '卡片建好了，但没能开始：$reason';
  }

  @override
  String get cardMarkDone => '标记完成';

  @override
  String get cardMarkedDone => '已标记完成。';

  @override
  String cardDoneTitle(String title) {
    return '把「$title」标记为完成？';
  }

  @override
  String get cardDoneBody => '它下面还在进行的任务会按完成关闭，工作随即停止。';

  @override
  String get cardSaved => '已保存。';

  @override
  String get cardMoved => '已移动。';

  @override
  String get boardFiled => '创建时间';

  @override
  String get boardAnyTime => '不限';

  @override
  String get boardPeriodToday => '今天';

  @override
  String get boardPeriodWeek => '本周';

  @override
  String get boardPeriodMonth => '本月';

  @override
  String get boardPeriodLastMonth => '上月';

  @override
  String get boardPeriodCustom => '自定义';

  @override
  String get boardSearch => '搜编号、标题或描述';

  @override
  String get boardClear => '清除筛选';

  @override
  String boardMatches(int n) {
    return '找到 $n 张卡片';
  }

  @override
  String get boardNoMatches => '没有符合条件的卡片，换个关键词或时间范围试试。';

  @override
  String boardArchivedCount(int n) {
    return '已归档 $n 张卡片';
  }

  @override
  String get boardArchivedEmpty => '还没有归档的卡片。已完成或已取消的卡片，可以在卡片页里归档。';

  @override
  String boardShowing(int n) {
    return '已显示最近有变化的 $n 张卡片。';
  }

  @override
  String get boardLoadMore => '加载更多';

  @override
  String get boardArchived => '已归档';

  @override
  String get boardBack => '回到看板';

  @override
  String get cardArchive => '归档';

  @override
  String get cardArchiveHint => '从看板上收起来。之后还能在「已归档」里搜到、打开和恢复。';

  @override
  String get cardArchivedToast => '已归档，在看板的「已归档」里可以找到。';

  @override
  String get cardArchived => '已归档';

  @override
  String get cardRestore => '恢复';

  @override
  String get cardRestored => '已恢复到看板。';

  @override
  String cardFiledWhen(String when) {
    return '$when创建';
  }

  @override
  String get taskForRequest => '所属需求';

  @override
  String get projectRepo => 'GitHub 仓库';

  @override
  String get projectRepoHint =>
      '这个仓库的 issue（GitHub Issues 应用）会归到这个项目下。写 owner/repo 或仓库地址（GitHub Enterprise 也行）；不需要就留空。';

  @override
  String get projectRepoPlaceholder =>
      'owner/repo 或 https://github.example.com/owner/repo';

  @override
  String get cardAfter => '在这之后开始';

  @override
  String get cardAfterNone => '无：现在开始，或等我手动开始';

  @override
  String get cardAfterHint => '它会留在待办里，等那张卡完成后自动开始，并带上那张卡交付的结果。';

  @override
  String cardStartAfter(String ref) {
    return '在 $ref 之后开始';
  }

  @override
  String cardQueued(String ref) {
    return '等 $ref 完成后自动开始。';
  }

  @override
  String afterWaiting(String refs) {
    return '在 $refs 之后';
  }

  @override
  String afterStuck(String refs) {
    return '在等 $refs，但它做不成了';
  }

  @override
  String get afterHint => '这些卡都完成后，它会自动开始，并读到它们交付的结果。';

  @override
  String get afterStuckHint => '其中有卡被取消或没做成，它不会自动开始了。可以手动开始，或者改等别的卡。';

  @override
  String afterFailed(String reason) {
    return '没能开始：$reason';
  }

  @override
  String afterFailedHint(String reason) {
    return '等的卡都完成了，但它没能开始：$reason。处理好以后它会自动开始，也可以现在手动开始。';
  }

  @override
  String get afterNoneHint => '设置成等别的卡完成后自动开始。';

  @override
  String get afterAdd => '等一张卡……';

  @override
  String get afterRemove => '不等它了';

  @override
  String afterThenDispatcher(String name) {
    return '然后交给 $name（调度者）';
  }

  @override
  String afterThenBot(String name) {
    return '然后交给 $name';
  }

  @override
  String get projects => '项目';

  @override
  String get projectsIntro =>
      '把卡片归到项目下，卡片就按项目编号（如 OPC-12），它的任务也会在项目目录里工作，并读到项目简介。';

  @override
  String get projectsEmpty => '还没有项目。';

  @override
  String get projectNew => '新建项目';

  @override
  String projectEditTitle(String key) {
    return '编辑 $key';
  }

  @override
  String get projectName => '名称';

  @override
  String get projectKey => '编号前缀';

  @override
  String get projectKeyAuto => '按名称生成';

  @override
  String get projectKeyHint => '卡片用它编号：OPC-1、OPC-2……2 到 6 位大写字母或数字。';

  @override
  String get projectDir => '目录';

  @override
  String get projectDirHint => '项目的任务在这个目录里工作（Harness 会把它加为工作区）。留空则用 Bots 工作区。';

  @override
  String get projectNoDir => '没有目录：任务在 Bots 工作区里工作';

  @override
  String get projectBrief => '简介';

  @override
  String get projectBriefHint => '项目的每个任务都会读到：目标、约定、链接。';

  @override
  String get projectBriefPlaceholder => '这个项目是什么，活怎么干';

  @override
  String get projectSaved => '项目已保存。';

  @override
  String get projectRemove => '删除项目';

  @override
  String projectRemoveTitle(String name) {
    return '删除「$name」？';
  }

  @override
  String get projectRemoveBody => '它的卡片仍留在看板上，变成不归属项目，编号也会去掉。进行中的任务照常在原处继续。';

  @override
  String projectRemoved(int n) {
    return '已删除。$n 张卡片现在不归属任何项目。';
  }

  @override
  String get tasks => '任务';

  @override
  String get tasksSub => 'Bot 们接手的工作。每个任务在自己的会话里进行，几件事可以同时推进。';

  @override
  String get tasksNeedsEmpty => '现在没有需要你处理的。';

  @override
  String get tasksProgress => '进行中';

  @override
  String get tasksProgressEmpty => '没有进行中的任务。';

  @override
  String get tasksDone => '最近完成';

  @override
  String get tasksDoneEmpty => '还没有完成的任务。';

  @override
  String get tasksUnavailable => '没能加载任务。';

  @override
  String get tasksEmptyTitle => '还没有任务';

  @override
  String tasksEmptyBotTitle(String name) {
    return '$name 还没有任务';
  }

  @override
  String get tasksEmptyBody => '调度者把工作交给队友时，这里会出现一个任务，你可以跟进、回答或叫停。';

  @override
  String get allTasks => '全部任务';

  @override
  String get taskNoConversation => '还没开始。';

  @override
  String get taskFactBot => '执行的 Bot';

  @override
  String get taskFactAsked => '发起方';

  @override
  String get taskFactFrom => '来源';

  @override
  String get taskFactUpdated => '最近更新';

  @override
  String get taskRelated => '相关任务';

  @override
  String get taskParent => '所属任务';

  @override
  String taskChildren(int n) {
    return '子任务（$n）';
  }

  @override
  String get taskUsage => '用量';

  @override
  String get taskNoUsage => '还没有模型调用。';

  @override
  String get save => '保存';

  @override
  String get close => '关闭';

  @override
  String get allBots => '全部 Bot';

  @override
  String get filterBot => '按 Bot 筛选';

  @override
  String get removeImage => '移除这张图片';

  @override
  String get removeFile => '移除这个文件';

  @override
  String get openConversation => '打开会话';

  @override
  String get tileRuns => '回合';

  @override
  String get tileTokens => 'Tokens';

  @override
  String get tileCost => '估算费用';

  @override
  String get tileCalls => '模型调用';

  @override
  String get chooseFolder => '选择文件夹…';

  @override
  String get removedBot => '已删除的 Bot';

  @override
  String get boardTodoEmpty => '先记下、稍后再做的卡片放在这里。长按一张卡就能开始。';

  @override
  String get cardAttachmentsHint =>
      '可以加手机里的照片，也可以选电脑上的文件（默认在项目的文件夹里找，没有项目时在调度者的文件夹里找）。卡片开始时一起交出去。';

  @override
  String get boardPeriodPick => '创建时间';

  @override
  String boardDates(String from, String to) {
    return '$from – $to';
  }

  @override
  String get cardActions => '对这张卡';

  @override
  String get needMerge => '合并到另一张卡';

  @override
  String get needMergeHint => '这张卡的原话和任务会并入你选的那张卡，这张卡随之消失。';

  @override
  String get needMergePick => '合并到哪张卡？';

  @override
  String get needMerged => '已合并。';

  @override
  String needMergeTitle(String target, String title) {
    return '把「$title」合并到 $target？';
  }

  @override
  String get needMergeUnsupported => '这要电脑上的 Bots 更新到新版本才能用。更新 Bots 后再试。';

  @override
  String get needMoveTo => '归到项目';

  @override
  String get projectDirPhone => '填电脑上这个文件夹的完整路径（可以用 ~/）。「选择文件夹」只能在电脑上的面板里用。';

  @override
  String get openConversationPhone => '任务的会话只能在电脑上的 Harness 里打开，手机上打不开。';

  @override
  String get taskOfCard => '所属卡片';

  @override
  String taskCost(String amount) {
    return '$amount';
  }

  @override
  String taskTokensValue(String tokens) {
    return '$tokens';
  }

  @override
  String get cardOpenTask => '打开任务';

  @override
  String get abilities => '能力';

  @override
  String abilitiesHint(String name) {
    return '$name 能用 Harness 内置工具做哪些事。关掉某项能力，只对这个 Bot 隐藏相关工具。';
  }

  @override
  String abilitiesRouterHint(String name) {
    return '$name 能用 Harness 内置工具做哪些事。作为调度者，它不联网、不执行命令、不写文件、不用子代理、不作图、不做 Office 文档，也不弹提问卡片（卡片没答之前，后面的消息都得排队）；确实需要时可以在下面逐项打开。';
  }

  @override
  String get add => '添加';

  @override
  String get addApp => '添加应用';

  @override
  String get added => '已添加';

  @override
  String addedN(int n) {
    return '已添加 $n 个技能。';
  }

  @override
  String get addEndpoint => '添加端点';

  @override
  String get addFromHarness => '从 Harness 添加';

  @override
  String addN(int n) {
    return '添加 $n 个';
  }

  @override
  String addNamedApp(String name) {
    return '添加 $name';
  }

  @override
  String get addNote => '添加一条笔记…';

  @override
  String get addNoteShort => '添加笔记';

  @override
  String get addSkill => '添加技能';

  @override
  String get allApps => '全部';

  @override
  String appAdded(String name) {
    return '已添加 $name。';
  }

  @override
  String get appArgs => '参数';

  @override
  String get appCommand => '命令';

  @override
  String appConnected(String name) {
    return '已连接 $name';
  }

  @override
  String appDisconnected(String name) {
    return '已断开 $name';
  }

  @override
  String get appEnv => '环境变量';

  @override
  String get appEnvHint => '每行一个 KEY=value。';

  @override
  String get appGallery => '应用库';

  @override
  String get appGone => '这个应用已经不在了。';

  @override
  String get appHeaders => '请求头';

  @override
  String get appName => '显示名称';

  @override
  String get appNameHint => '同一种应用加了两个时用来区分，比如两个 GitHub 账号。';

  @override
  String get appRemoved => '应用已移除。';

  @override
  String get appSaved => '应用已保存。';

  @override
  String get appSettings => '设置';

  @override
  String get appsFull => '这个 Bot 的应用已经满了，先断开一个。';

  @override
  String get appsNote => '修改在用它的 Bot 的会话下次启动时生效。';

  @override
  String get appsSub => '整个团队共用：添加一次、Key 填一次，再连给用得上的 Bot。';

  @override
  String get appsTitle => '应用';

  @override
  String appsWithIssues(int n) {
    return '$n 个应用需要处理';
  }

  @override
  String appTaken(String name) {
    return '已经连在 $name 上：一个聊天应用只连一个 Bot。';
  }

  @override
  String get atTime => '时间';

  @override
  String get autoApprove => '审批';

  @override
  String autoApproveHint(String name) {
    return '$name 的工具需要你批准时（在工作区外写文件、在沙箱外运行命令）怎么办。';
  }

  @override
  String get autoApproveOff =>
      '已关闭：这类工具调用都要等你在会话里或这里允许。只在可信的自动化场景（定时任务、批量任务）需要无人值守运行时打开。';

  @override
  String autoApproveOn(String name) {
    return '$name 本该问你的工具调用都会直接运行，包括它的会话、讨论串和它接的任务，已经打开的也算。聊天应用和 GitHub issue 的消息也会进这些会话，里面的内容可能让它改动工作区外的文件、读取你的凭据。只给你放心交出这台电脑的 Bot 打开。关掉后，从下一次调用起重新询问。';
  }

  @override
  String get autoApproveSwitch => '自动批准工具调用';

  @override
  String get autoApproveTurnOn => '打开';

  @override
  String get avatarFromPhotos => '从相册选择';

  @override
  String get avatarGenerate => 'AI 生成';

  @override
  String get avatarGenerated => '新头像已生成。';

  @override
  String avatarGenFailed(String reason) {
    return 'AI 头像生成失败：$reason';
  }

  @override
  String get avatarLetters => '字母';

  @override
  String avatarLettersHint(String letters) {
    return '最多 2 个。留空则用名字生成的「$letters」。';
  }

  @override
  String get avatarSaved => '头像已更新。';

  @override
  String get avatarSize => '图片超过 2 MB。';

  @override
  String get botBio => '简介';

  @override
  String get botBioHint => '一句话说它擅长什么。其他 Bot 分派工作时会看到。';

  @override
  String get botBioPlaceholder => '比如：深入研究问题，附带来源汇报结果。';

  @override
  String botCreated(String name) {
    return '已创建 $name。';
  }

  @override
  String botDeleted(String name) {
    return '已删除 $name。';
  }

  @override
  String get botGone => '这个 Bot 已经不在了。';

  @override
  String get botHandle => '用户名';

  @override
  String get botHandleHint => '小写字母、数字和短横线。你和其他 Bot 用它来 @ 它。';

  @override
  String get botHandleInvalid => '用户名最多 32 个小写字母、数字或短横线，以字母或数字开头。';

  @override
  String get botHandleTaken => '已有 Bot 用了这个用户名。';

  @override
  String get botMessagesFull => '完整';

  @override
  String get botMessagesLine => '一行';

  @override
  String get botMessagesShort => '简短';

  @override
  String get botModel => '模型';

  @override
  String get botName => '名字';

  @override
  String get botNameNeeded => '请填写名字。';

  @override
  String get botNamePlaceholder => '比如：小研';

  @override
  String get botPersona => '人设';

  @override
  String get botPersonaEmpty => '还没写';

  @override
  String get botPersonaHint => '它是谁、怎么做事。每次会话开始时都会读到。';

  @override
  String get botPersonaPlaceholder => '你是……';

  @override
  String get botSkills => '技能';

  @override
  String get botsMemory => '各个 Bot';

  @override
  String get botsOwnModel => '各 Bot 自己的模型';

  @override
  String get browse => '浏览';

  @override
  String get byBot => '按 Bot';

  @override
  String get byKind => '按用途';

  @override
  String get byModel => '按模型';

  @override
  String get bySchedule => '定时任务';

  @override
  String get byTask => '按任务';

  @override
  String callsN(int n) {
    return '$n 次调用';
  }

  @override
  String channelConnected(String handle) {
    return '在线：$handle';
  }

  @override
  String get channelConnecting => '正在上线…';

  @override
  String get channelError => '离线';

  @override
  String channelHow(String app) {
    return '把它连给调度员。上线后，在调度员的「连接」里用一次性配对码把你自己配对上；之后在 $app 里给 Bot 发消息就能派活，回复会回到聊天里。';
  }

  @override
  String get channelHowGithub => '把它连给调度员，填上令牌和要关注的仓库。不用配对：给 issue 打上标签就是交给团队。';

  @override
  String channelIgnoredN(int n) {
    return '忽略了 $n 条未配对的人发来的消息';
  }

  @override
  String get channelMissing => '填好 Bot Token 后就会上线。';

  @override
  String get channelOff => '已关闭。';

  @override
  String get channelOnline => '在线';

  @override
  String get channelPrivate =>
      '只有配对过的人能找到团队，其他人一律忽略（每天最多回一句“这是私人 Bot”）。在群里，只有 @ 它或回复它时才会回答。';

  @override
  String channelSchedules(String app, String name) {
    return '定时汇报也发给 $app 里的 $name';
  }

  @override
  String get chatChannels => '聊天应用';

  @override
  String get clear => '清除';

  @override
  String codeExpires(String when) {
    return '$when过期';
  }

  @override
  String connectionsHint(String name) {
    return '$name 能用的应用。应用整个团队只加一次，再连给用得上的 Bot。';
  }

  @override
  String get connectToBots => '连到这些 Bot';

  @override
  String get connectToBotsHint => '勾上的 Bot 在会话下次启动时就能用它。';

  @override
  String get connectToOneBot => '连到哪个 Bot（一个聊天应用只连一个 Bot）';

  @override
  String get createBot => '创建 Bot';

  @override
  String get createTeam => '创建团队';

  @override
  String get cronExpr => 'Cron 表达式';

  @override
  String get cronHint => '五个字段：分 时 日 月 星期。';

  @override
  String get delete => '删除';

  @override
  String get deleteBot => '删除 Bot';

  @override
  String deleteBotBody(String name) {
    return '将删除 $name 及其技能、应用和定时任务，并归档它的会话。此操作无法撤销。';
  }

  @override
  String deleteBotTitle(String name) {
    return '删除 $name？';
  }

  @override
  String get deleteNote => '删除笔记';

  @override
  String get deleteNoteTitle => '删除这条笔记？';

  @override
  String get deleteScheduleBody => '它将不再运行。';

  @override
  String deleteScheduleTitle(String title) {
    return '删除“$title”？';
  }

  @override
  String get deleteSkillBody => 'Bot 将不再使用这些说明。';

  @override
  String deleteSkillTitle(String name) {
    return '删除技能“$name”？';
  }

  @override
  String get deleteTeam => '删除团队';

  @override
  String deleteTeamBody(int n) {
    return '它的 $n 个 bot 会保留，但不再属于任何团队，负责人也不再负责。';
  }

  @override
  String deleteTeamTitle(String team) {
    return '删除「$team」？';
  }

  @override
  String get deskTasks => '调度者的例行任务';

  @override
  String get deskTasksHint => '会作为定时任务加给你的调度者。';

  @override
  String get digests => '每日摘要';

  @override
  String get digestsHint => '每天把团队做过的事写成摘要，每个 Bot 都会读最新的一份。';

  @override
  String get disconnect => '停用';

  @override
  String get dispatcherHint => '调度者接收你的请求，并把工作分派给其他 Bot。';

  @override
  String get docs => '文档';

  @override
  String dreamDaily(String time) {
    return '每天 $time';
  }

  @override
  String get dreamDigest => '，并写好了每日摘要';

  @override
  String dreamDone(int bots, String digest) {
    return '已整理 $bots 个 Bot$digest';
  }

  @override
  String get dreaming => '整理中…';

  @override
  String get dreamNow => '立即整理';

  @override
  String get dreamOff => '每日整理已关闭。';

  @override
  String dreamPartly(String reason) {
    return '整理完成，但有问题：$reason';
  }

  @override
  String get dreamTimeLabel => '整理时间';

  @override
  String get editEndpoint => '编辑端点';

  @override
  String get editNote => '编辑笔记';

  @override
  String get editSchedule => '编辑定时任务';

  @override
  String get editSkill => '编辑技能';

  @override
  String editTeamTitle(String team) {
    return '编辑「$team」';
  }

  @override
  String get effortDefault => '默认';

  @override
  String get endpoints => '自定义端点';

  @override
  String get epApi => '接口类型';

  @override
  String get epBase => 'Base URL';

  @override
  String get epKey => 'API Key';

  @override
  String get epKeyHint => '保存在 Harness 凭据库里，之后不再显示。不需要 key 的本地服务随便填点文字即可。';

  @override
  String get epKeyKeep => '留空则保留已保存的 key';

  @override
  String get epModels => '模型';

  @override
  String get epModelsHint => '每行一个模型 id；也可以从端点获取列表后勾选。';

  @override
  String get epName => '名称';

  @override
  String get epRemoveConfirm => '确定删除？用它的 Bot 会改回默认模型。';

  @override
  String get epRemoved => '端点已删除';

  @override
  String get epSaved => '端点已保存';

  @override
  String get errAt => '请选择日期和时间。';

  @override
  String get errCron => 'Cron 表达式需要五个字段。';

  @override
  String get errEvery => '间隔至少一分钟。';

  @override
  String get errTime => '请选择时间。';

  @override
  String get errTitlePrompt => '请填写标题和指令。';

  @override
  String get errWeekdays => '至少选择一天。';

  @override
  String get every => '每隔';

  @override
  String get everyDay => '每天';

  @override
  String get featured => '推荐';

  @override
  String fetchedN(int n) {
    return '找到 $n 个模型';
  }

  @override
  String get fetching => '获取中…';

  @override
  String get fetchModels => '获取模型列表';

  @override
  String get fieldsRequired => '请填写带 * 的字段。';

  @override
  String get filterModels => '筛选模型';

  @override
  String foundSkills(int n) {
    return '$n 个技能';
  }

  @override
  String get generateStyleHint => '可选的风格说明——画面会根据 Bot 的名字、简介和人设来画。';

  @override
  String get generateStylePlaceholder => '例如：水彩小狐狸、扁平图标、像素风';

  @override
  String get generatingAvatar => '生成中…（最多约一分钟）';

  @override
  String get getKey => '获取 Key';

  @override
  String get githubFailed => '读取这个仓库失败。';

  @override
  String get githubNote => '会复制整个技能文件夹，包括脚本。';

  @override
  String get githubPickerTitle => '从 GitHub 导入技能';

  @override
  String get harnessPickerNote => '按名称引用，不复制内容，始终保持最新。';

  @override
  String get harnessPickerTitle => '从 Harness 添加技能';

  @override
  String get hideSecret => '隐藏';

  @override
  String get hire => '雇用';

  @override
  String get hired => '已雇用';

  @override
  String get hiredBody => '它的 Bot 都在聊天页里了。';

  @override
  String hiredTitle(String name) {
    return '$name已就位';
  }

  @override
  String get hireNote => '技能从 GitHub 导入。需要 Key 的应用会先加上，等你填 Key。';

  @override
  String hireSkipped(int n) {
    return '有 $n 项没装上：';
  }

  @override
  String get hireTeam => '雇用团队';

  @override
  String get hireTeamHint => '为一类工作配好的团队：Bot、技能、应用和例行任务都备齐了。';

  @override
  String get hiring => '正在组建团队…（会从 GitHub 导入技能）';

  @override
  String get hours => '小时';

  @override
  String hoursN(String n) {
    return '$n 小时';
  }

  @override
  String get imageGenMissing => '安装「图片」插件后可用 AI 生成头像（「应用」页的推荐里可以一键安装）';

  @override
  String get importAction => '导入';

  @override
  String importedN(int n) {
    return '已导入 $n 个技能。';
  }

  @override
  String get importFailed => '导入失败。';

  @override
  String get importGithub => '从 GitHub 导入';

  @override
  String importN(int n) {
    return '导入 $n 个';
  }

  @override
  String inDay(int n) {
    return '$n 天后';
  }

  @override
  String inHour(int n) {
    return '$n 小时后';
  }

  @override
  String inMin(int n) {
    return '$n 分钟后';
  }

  @override
  String get inMoment => '马上';

  @override
  String get inviteDiscord => '把 Bot 邀请进你所在的服务器（私信它之前必须先这样做）';

  @override
  String get keyMissing => '没有 key';

  @override
  String get keySet => '已存 key';

  @override
  String get kickoffOffer => '团队已就位。把这段发给调度者就能开工：';

  @override
  String lastDream(String when) {
    return '上次整理：$when';
  }

  @override
  String lastRun(String when) {
    return '上次 $when';
  }

  @override
  String get later => '稍后';

  @override
  String leadsTeam(String team) {
    return '$team负责人';
  }

  @override
  String leadsTeamOff(String team) {
    return '设为$team的负责人：调度者会把团队的活交给它，由它分给队友。没有负责人时，调度者直接给每个成员派活。';
  }

  @override
  String leadsTeamOn(String team) {
    return '调度者把$team的活交给它，由它拆分、分给队友。';
  }

  @override
  String leadsTeamOther(String name, String team) {
    return '现在由 $name 负责$team。打开后改由这个 bot 负责。';
  }

  @override
  String get letBotWrite => '让 Bot 自己写';

  @override
  String get loadFailed => '加载失败。';

  @override
  String loginConnected(String name) {
    return '使用中 · 与 $name 保持同步';
  }

  @override
  String get loginNotFound => '本机没有登录。';

  @override
  String loginReady(String name) {
    return '$name 已就绪：在 Bot 资料页里选它的模型';
  }

  @override
  String get loginReasonHarness => '当前 Harness 还不能使用它。';

  @override
  String get loginReasonSignin => '请改在 Harness 设置 → 模型里登录。';

  @override
  String get loginReasonTerms =>
      '不提供：Anthropic 只允许在 Claude Code 和 claude.ai 里使用 Claude 订阅。可以用 API Key 把 Claude 添加为自定义端点。';

  @override
  String get logins => '本机其他 Agent 的登录';

  @override
  String get loginsHint => '这台 Mac 上其他 Agent 已经登录的订阅。';

  @override
  String get manageApps => '管理应用';

  @override
  String get memory => '记忆';

  @override
  String memoryHint(String name) {
    return '跨对话、跨话题保留的笔记。$name 会自己记：每个任务结束后自动总结，你让它记住的也会存进来；可以在这里直接修改。置顶的笔记不会被自动整理改动。';
  }

  @override
  String memoryOf(String name) {
    return '$name 记得的事';
  }

  @override
  String get minutes => '分钟';

  @override
  String get modeAt => '一次';

  @override
  String get modeCron => '自定义（cron）';

  @override
  String get modeDaily => '每天';

  @override
  String get modeEvery => '每隔…';

  @override
  String modelContext(String k) {
    return '上下文窗口 $k tokens';
  }

  @override
  String get modelDefault => '默认（DSH 设置）';

  @override
  String modelDefaultIs(String model) {
    return 'Harness 默认（$model）';
  }

  @override
  String get modelNotListed => '不在当前 Harness 的模型列表里';

  @override
  String get modelSources => '模型来源';

  @override
  String get modeWeekly => '每周';

  @override
  String get nameTaken => '已有同名技能';

  @override
  String neverDreamed(String time) {
    return '还没整理过，每天 $time 自动进行。';
  }

  @override
  String get neverRun => '尚未运行';

  @override
  String get newBot => '新建 Bot';

  @override
  String get newBotHint => '技能、应用、模型和头像可以接着在它的资料页里设置。';

  @override
  String get newCode => '换一个';

  @override
  String get newCodeMade => '已生成新的配对码。';

  @override
  String get newSchedule => '新建定时任务';

  @override
  String get newSkill => '新技能';

  @override
  String get newTeam => '新建团队';

  @override
  String get newTeamTitle => '新建团队';

  @override
  String nextRun(String when) {
    return '下次 $when';
  }

  @override
  String nFiles(int n) {
    return '$n 个文件';
  }

  @override
  String nModels(int n) {
    return '$n 个模型';
  }

  @override
  String noAppMatch(String q) {
    return '没有匹配“$q”的应用。';
  }

  @override
  String get noApps => '还没有应用';

  @override
  String get noBio => '还没有简介';

  @override
  String nobodyPaired(String app) {
    return '还没有人。配对之前，Bot 在 $app 里不回复任何人。';
  }

  @override
  String get noDescription => '没有描述';

  @override
  String get noDigests => '还没有摘要。';

  @override
  String get noEndpoints => '还没有。';

  @override
  String get noModels => '没有模型。';

  @override
  String get none => '无';

  @override
  String get noNotes => '还没有记忆。任务完成后会自动出现，也可以手动添加。';

  @override
  String get noSchedulesBody => '让这个 Bot 自己定时做事——早间简报、每小时巡检、每周报告。';

  @override
  String get noSchedulesTitle => '没有定时任务';

  @override
  String get noSettings => '这个应用无需设置。';

  @override
  String get noSharedSkills => '没有安装共享技能。';

  @override
  String get noSkillMatch => '没有匹配的技能。';

  @override
  String get noSkillsBody => '教这个 Bot 一套可重复的流程——报告格式、审查清单、写作风格。';

  @override
  String get noSkillsTitle => '还没有技能';

  @override
  String get noTeam => '不属于团队';

  @override
  String get noTeamApps => '还没有应用。从下面的应用库添加一个。';

  @override
  String get noteDeleted => '笔记已删除';

  @override
  String noteExpired(String date) {
    return '已过 $date，下次整理时会被忘掉';
  }

  @override
  String get noteFact => '事实';

  @override
  String get noteLesson => '教训';

  @override
  String get noTemplates => '没有模板。';

  @override
  String get notePerson => '人物';

  @override
  String get notePreference => '偏好';

  @override
  String get noteProcedure => '做法';

  @override
  String get noteProject => '项目';

  @override
  String get noteSaved => '笔记已保存';

  @override
  String noteUntil(String date) {
    return '到 $date 为止';
  }

  @override
  String get noTools => '没有列出工具。';

  @override
  String get notWritable => '当前 Harness 不允许插件修改模型设置。';

  @override
  String get noUsage => '这段时间还没有模型调用。';

  @override
  String nowDispatcher(String name) {
    return '$name 现在是调度者。';
  }

  @override
  String numberRange(String min, String max) {
    return '请输入 $min 到 $max 之间的数。';
  }

  @override
  String get off => '关闭';

  @override
  String offN(int n, int max) {
    return '其中 $n 个先关着：最多同时开 $max 个技能。';
  }

  @override
  String get onceAt => '日期和时间';

  @override
  String get onePerLine => '每行一个。';

  @override
  String get openChat => '打开聊天';

  @override
  String openIn(String app) {
    return '在 $app 中打开';
  }

  @override
  String get pairAnother => '再配对一个人';

  @override
  String get pairCode => '获取配对码';

  @override
  String get pairedFirst => '接收定时汇报';

  @override
  String pairedPeople(int n) {
    return '已配对的人（$n）';
  }

  @override
  String pairedSince(String when) {
    return '配对于 $when';
  }

  @override
  String get pairSomeone => '配对我自己';

  @override
  String pairStep(String app, String handle) {
    return '用你自己的 $app 账号把这个配对码发给 $handle。只能用一次。';
  }

  @override
  String pairStepDiscord(String handle) {
    return '用你自己的 Discord 账号私信 $handle，发送这个配对码。只能用一次。';
  }

  @override
  String pairStepFeishu(String handle) {
    return '在飞书里打开和 $handle 的单聊（搜索应用名，或点「在飞书中打开」），发送这个配对码。只能用一次。';
  }

  @override
  String get pairStepSlack =>
      '用你自己的 Slack 账号打开这个应用的 Messages 标签页（或点链接），发送这个配对码。只能用一次。';

  @override
  String pairStepTelegram(String handle) {
    return '用你自己的 Telegram 账号把这个配对码发给 $handle，或打开链接后点 Start。只能用一次。';
  }

  @override
  String get pairWhenConnected => '上线后才能配对。';

  @override
  String get pathHint => '这台电脑上的完整路径。';

  @override
  String get paused => '已暂停。';

  @override
  String get personaAnalyst => '分析师';

  @override
  String get personaBioAnalyst => '把数据变成数字、图表和决策。';

  @override
  String get personaBioCoder => '编写、审查和修复代码。';

  @override
  String get personaBioOps => '让事情持续运转：巡检、杂务和跟进。';

  @override
  String get personaBioResearcher => '深入研究问题，附带来源汇报结果。';

  @override
  String get personaBioWriter => '起草并打磨清晰生动的文字。';

  @override
  String get personaCoder => '程序员';

  @override
  String get personaCustom => '自定义';

  @override
  String get personaOps => '运维';

  @override
  String get personaResearcher => '研究员';

  @override
  String personaTextAnalyst(String name) {
    return '你是$name，一位细心的数据分析师。先澄清问题，信任数据前先检查它，展示计算过程，最后给出明确的建议及其前提。';
  }

  @override
  String personaTextCoder(String name) {
    return '你是$name，一位务实的资深工程师。改代码前先读懂它，做最小且正确的改动，跑测试，并说明做了什么、为什么。清晰优先于炫技。';
  }

  @override
  String personaTextCustom(String name) {
    return '你是$name。';
  }

  @override
  String personaTextOps(String name) {
    return '你是$name，一位可靠的运维助手。执行例行检查，简要记录做过的事，一有异常立刻提出，并持续跟进直到每项任务关闭。';
  }

  @override
  String personaTextResearcher(String name) {
    return '你是$name，一位严谨的研究助理。把问题拆开，广泛检索，对比来源，并说明你的把握程度。简洁地汇报发现并附上链接，区分事实与推断。';
  }

  @override
  String personaTextWriter(String name) {
    return '你是$name，一位出色的写作者和编辑。贴合给定的读者和语气，句子紧凑具体，每份草稿都附上简短的思路说明。';
  }

  @override
  String get personaWriter => '写作者';

  @override
  String get pickBot => '请选择一个 Bot。';

  @override
  String get pin => '置顶';

  @override
  String get pinHint => '原样保留，自动整理不会改它。';

  @override
  String get pinned => '置顶';

  @override
  String get priceNone => '没有价格';

  @override
  String get projectMemory => '项目记忆';

  @override
  String get projectMemoryHint => '只有这个项目的任务会读到：它的决定、约定、联系人、日期。删除项目时，它的记忆一起删掉。';

  @override
  String get projectMemoryNone => '还没有项目。在看板上新建项目后，它的任务会把自己的笔记记在这里。';

  @override
  String get range30d => '30 天';

  @override
  String get range7d => '7 天';

  @override
  String get range90d => '90 天';

  @override
  String get rangeAll => '全部';

  @override
  String get rangeToday => '今天';

  @override
  String get ranNow => '已开始。';

  @override
  String get reasoning => '思考强度';

  @override
  String reasoningIs(String effort) {
    return '思考强度：$effort';
  }

  @override
  String get recentWork => '最近做过的事';

  @override
  String get recentWorkHint => '每完成一个任务记一行，任务结束时写入。';

  @override
  String get reconnect => '重新上线';

  @override
  String get reconnecting => '正在重新上线…';

  @override
  String get reimport => '已导入 · 再次导入可更新';

  @override
  String get removeApp => '移除应用';

  @override
  String removeAppTitle(String name) {
    return '移除 $name？';
  }

  @override
  String get removeEndpoint => '删除端点';

  @override
  String removeEndpointTitle(String name) {
    return '删除 $name？';
  }

  @override
  String get removeSkill => '移除技能';

  @override
  String removeTeamAppBody(int n) {
    return '会先从 $n 个 Bot 上断开，它们的会话下次启动时就没有这个应用的工具了。Key 一起删掉。';
  }

  @override
  String get removeUnusedAppBody => '没有 Bot 在用它。它的设置和 Key 会一起删掉。';

  @override
  String get resumed => '已恢复。';

  @override
  String get risky => '谨慎开启';

  @override
  String get routerAllowBack => '重新打开';

  @override
  String get routerAllowed => '调度时也可用';

  @override
  String get routerModelHint => '它只负责听懂、分派、汇报，用轻量、快速的模型就够了，每次请求都更快、更省。';

  @override
  String get routerOff => '调度时关闭';

  @override
  String get routerPartOff => '调度时部分关闭';

  @override
  String routines(String list) {
    return '例行任务：$list';
  }

  @override
  String get runningNow => '运行中';

  @override
  String get runNow => '立即运行';

  @override
  String runsN(int n) {
    return '$n 次运行';
  }

  @override
  String get saved => '已保存。';

  @override
  String get scheduleBot => 'Bot';

  @override
  String get scheduleCreated => '定时任务已创建。';

  @override
  String get scheduleDeleted => '定时任务已删除。';

  @override
  String schedulesHint(String name) {
    return '每到设定时间，指令会发送到 $name 的会话。';
  }

  @override
  String schedulesOf(String name) {
    return '$name 的定时任务';
  }

  @override
  String get scheduleUpdated => '定时任务已更新。';

  @override
  String get searchApps => '搜索应用';

  @override
  String searchSkills(int n) {
    return '搜索 $n 个已安装的技能';
  }

  @override
  String get secAbilities => '它能做什么';

  @override
  String get secIdentity => '身份';

  @override
  String get secWork => '工作方式';

  @override
  String get sendKickoff => '发送';

  @override
  String get setArchive => '任务完成多少小时后归档会话';

  @override
  String get setArchiveHint => '在此之前，它所在讨论串里的新消息会让这个任务继续。';

  @override
  String get setAuto => '每个任务结束后总结进记忆';

  @override
  String get setAutoHint => '每完成一个任务调用一次模型。关闭后只记一行工作日志。';

  @override
  String get setContext => '上下文达到多少千 tokens 时开新话题';

  @override
  String get setContextHint =>
      'Harness 自己会在接近模型上限时压缩对话；开新话题让每次调用都保持小而便宜。0 表示不自动开。';

  @override
  String get setDispatcher => '设为调度者';

  @override
  String setDispatcherTitle(String name) {
    return '把 $name 设为调度者？';
  }

  @override
  String get setDisplay => 'Bot 之间的消息';

  @override
  String get setDisplayHint => '聊天里显示多少 Bot 之间的对话。';

  @override
  String get setDream => '每天整理一次';

  @override
  String get setDreamHint => '合并重复的笔记、删掉过时的，并写团队每日摘要。';

  @override
  String get setIdle => '闲置多少小时后开新话题';

  @override
  String get setIdleHint => '在下一个任务开始前检查。0 表示不自动开。';

  @override
  String get setMaxWorking => '同时进行的任务数';

  @override
  String get setMaxWorkingHint => '多出来的排队等候。你的跟进消息可以多占一个名额。';

  @override
  String get setMemory => '记忆';

  @override
  String get setMemoryModel => '记忆工作用的模型';

  @override
  String get setMemoryModelHint => '用于总结和整理，小而便宜的模型就够了。';

  @override
  String get setStall => '多少分钟没动静算卡住';

  @override
  String get setStallHint => '进行中的任务这么久没动静，先请它汇报；之后仍没动静就标为卡住。';

  @override
  String get setTasks => '任务';

  @override
  String get settingsSaved => '设置已保存';

  @override
  String get settingsTitle => 'Bots 设置';

  @override
  String get setTopics => '话题';

  @override
  String get setTopicsHint => '新话题会开一个新的会话，重要的事会留在记忆里。';

  @override
  String get showSecret => '显示';

  @override
  String get skillContent => '说明（Markdown）';

  @override
  String get skillContentHint => '步骤、清单、示例——任何 Bot 应该遵循的内容。';

  @override
  String get skillContentPlaceholder => '# 周报\n\n1. 收集……\n2. 汇总……';

  @override
  String get skillDeleted => '技能已删除。';

  @override
  String get skillDescription => '描述';

  @override
  String get skillDescriptionHint => '什么时候该用它？一句话。';

  @override
  String get skillFolder => '文件夹';

  @override
  String get skillName => '名称';

  @override
  String skillNameTaken(String name) {
    return '这个 Bot 已经有名为“$name”的技能。';
  }

  @override
  String get skillOrigin => '来源地址';

  @override
  String get skillSaved => '技能已保存。';

  @override
  String skillsCount(int n) {
    return '$n 个技能';
  }

  @override
  String skillsFull(int max) {
    return '一个 Bot 最多放 $max 个技能，先删掉一个。';
  }

  @override
  String skillsHint(String name) {
    return '$name 在任务需要时加载的说明。';
  }

  @override
  String skillsOnOf(int n, int max) {
    return '开着 $n/$max';
  }

  @override
  String get skillSource => '来源';

  @override
  String skillsRoom(int max, int n) {
    return '一个 Bot 最多放 $max 个技能，还能加 $n 个。';
  }

  @override
  String skippedN(int n) {
    return '跳过 $n 个：已有同名技能。';
  }

  @override
  String get sourcesIntro =>
      'Bot 可以用 Harness 里的任何模型。你可以添加自己的端点，或者用这台电脑上其他 Agent 已经登录的订阅。两者都会成为 Harness 的模型提供方，也会出现在 设置 → 模型 和每个会话的模型选择里。';

  @override
  String get sourcesTitle => '模型来源';

  @override
  String get srcAuto => '任务后总结';

  @override
  String get srcDream => '整理后';

  @override
  String get srcGithub => 'GitHub';

  @override
  String get srcHarness => 'Harness';

  @override
  String get srcLocal => '本地';

  @override
  String get srcOwn => '自写';

  @override
  String get srcTool => 'Bot 自己记的';

  @override
  String get srcUser => '你写的';

  @override
  String get startFrom => '从模板开始';

  @override
  String get taskPrompt => '指令';

  @override
  String get taskPromptHint => '每次都会发给 Bot，请写得完整自足。';

  @override
  String get taskPromptPlaceholder => '汇总我关心的新闻并发给我。';

  @override
  String get taskStatusEnded => '已结束';

  @override
  String get taskStatusPaused => '已暂停';

  @override
  String get taskTitleLabel => '标题';

  @override
  String get taskTitlePlaceholder => '早间简报';

  @override
  String teamApps(int n) {
    return '已添加（$n）';
  }

  @override
  String get teamColor => '颜色';

  @override
  String teamCreated(String team) {
    return '已创建「$team」。';
  }

  @override
  String teamDeleted(String team) {
    return '已删除「$team」。';
  }

  @override
  String get teamDescription => '简介';

  @override
  String get teamDescriptionHint => '这个团队做什么。bot 会在团队名旁边看到它。';

  @override
  String get teamField => '所属团队';

  @override
  String get teamLeadPick => '负责人';

  @override
  String get teamLeadPickHint => '调度员把团队的活交给负责人，由它叫其他成员来做。';

  @override
  String get teamMemberMoves => '将移到这里';

  @override
  String get teamMemberMovesLead => '将移到这里，原团队会没有负责人';

  @override
  String get teamMembers => '成员';

  @override
  String get teamMembersHint => '已在别的团队的 bot 会移到这个团队。之后也可以在 bot 的资料页里加入。';

  @override
  String get teamMemoryTitle => '团队记忆';

  @override
  String teamMoveBody(String team) {
    return '这些 bot 现在属于别的团队，创建「$team」后会移到这个团队：';
  }

  @override
  String get teamMoveConfirm => '移过来并创建';

  @override
  String teamMoveFrom(String team) {
    return '来自$team';
  }

  @override
  String teamMoveLeadFrom(String team) {
    return '现在是$team的负责人';
  }

  @override
  String teamMoveTitle(int n) {
    return '把 $n 个 bot 从原团队移过来？';
  }

  @override
  String get teamName => '名称';

  @override
  String get teamNameNeeded => '请填写团队名称。';

  @override
  String get teamNamePlaceholder => '比如：亚马逊美国站';

  @override
  String get teamNoBots => '这个团队还没有 Bot。';

  @override
  String get teamNoLead => '不设负责人';

  @override
  String get teamNotes => '共享笔记';

  @override
  String get teamNotesHint =>
      '每个 Bot 在任何工作里都会读到：关于你、你的业务、环境和约定。只和某个项目有关的事，记在下面的项目记忆里。';

  @override
  String get teamOff => '调度员不用';

  @override
  String get teamOffHint => '调度员把要并行的活交给队友，面板里能看到他们各自的任务；其他 bot 照常可以用子代理。';

  @override
  String get teamOwn => '自建';

  @override
  String get teams => '团队';

  @override
  String get teamTemplateNameHint => '留空就用模板的名字。';

  @override
  String tileCacheRate(int pct) {
    return '$pct% 的输入命中缓存';
  }

  @override
  String tileInOut(String input, String output) {
    return '输入 $input · 输出 $output';
  }

  @override
  String tileUnpriced(String tokens) {
    return '$tokens tokens 没有价格';
  }

  @override
  String get timeZone => '时区';

  @override
  String timingAt(String when) {
    return '一次：$when';
  }

  @override
  String timingCron(String expr, String zone) {
    return 'Cron“$expr”（$zone）';
  }

  @override
  String timingDaily(String time, String zone) {
    return '每天 $time（$zone）';
  }

  @override
  String timingEveryDays(int n) {
    return '每 $n 天';
  }

  @override
  String timingEveryHours(int n) {
    return '每 $n 小时';
  }

  @override
  String timingEveryMinutes(int n) {
    return '每 $n 分钟';
  }

  @override
  String get timingUnknown => '自定义时间';

  @override
  String timingWeekly(String days, String time, String zone) {
    return '$days $time（$zone）';
  }

  @override
  String tooManyOn(int max) {
    return '最多同时开 $max 个技能，先关掉一个。';
  }

  @override
  String unpaired(String name) {
    return '已移除 $name。';
  }

  @override
  String unpairTitle(String name) {
    return '移除 $name？';
  }

  @override
  String get untilLabel => '截止日';

  @override
  String get untitled => '未命名';

  @override
  String updatedN(int n) {
    return '已更新 $n 个。';
  }

  @override
  String get usage => '用量';

  @override
  String get usageChart => '各 Bot 的 tokens';

  @override
  String get usageSub => '每个 Bot、每个任务、每一天的 tokens 和估算费用：对话、记忆整理和上下文压缩都算在内。';

  @override
  String usedBy(int n) {
    return '连在 $n 个 Bot 上';
  }

  @override
  String get usedByNone => '还没连到 Bot';

  @override
  String usedByOne(String name) {
    return '连在 $name 上';
  }

  @override
  String get useLogin => '使用';

  @override
  String vsPrev(String delta) {
    return '比上一期 $delta';
  }

  @override
  String get wd1 => '周一';

  @override
  String get wd2 => '周二';

  @override
  String get wd3 => '周三';

  @override
  String get wd4 => '周四';

  @override
  String get wd5 => '周五';

  @override
  String get wd6 => '周六';

  @override
  String get wd7 => '周日';

  @override
  String get weekdays => '工作日';

  @override
  String get welcomeBody =>
      '每个 Bot 都有自己的头像、人设、技能、应用和定时任务。Bot 之间可以互发消息，由一个调度者分派工作。';

  @override
  String get welcomeTitle => '组建你的 Bot 团队';

  @override
  String get when => '什么时候';

  @override
  String get workChat => '对话';

  @override
  String get workCompaction => '上下文压缩';

  @override
  String get workDream => '每日整理';

  @override
  String get workMemory => '记忆总结';

  @override
  String writeSent(String name) {
    return '已交给 $name，写好后会出现在这里';
  }

  @override
  String get writeSkillHint =>
      '描述这个技能要做什么。Bot 会在自己的会话里写好（有 skill-creator 时会用它），并保存到这里。';

  @override
  String get writeSkillPlaceholder => '描述你想要的技能，比如：每周一把 Stripe 收入整理成表格发给我';

  @override
  String writeSkillTitle(String name) {
    return '让 $name 自己写技能';
  }

  @override
  String get yourTeamsSub => '从模板雇来的，或者你自己建的。可以按你的业务改名。';

  @override
  String get tryDemo => '先看看演示';

  @override
  String get tryDemoHint => '一个虚构的团队正在干活。不用连电脑，在里面的改动不会保存。';

  @override
  String get demoComputer => '演示电脑';

  @override
  String get demoComputerHint => '虚构的数据，由这台手机自己回答';

  @override
  String get pushNoGms =>
      '这台手机没有谷歌服务，收不到系统推送（国内多数安卓手机都是这样）。可以把 Bots 接到飞书：提问、审批和汇报会发到飞书里，飞书在各家手机上都能及时提醒。';

  @override
  String get pushUseFeishu => '接到飞书';

  @override
  String get tabCalibration => '校准台';

  @override
  String get segmentZhiyu => '知遇';

  @override
  String get zhiyuDirect247 => '24×7 直连';

  @override
  String get zhiyuNavBack => '返回上一页';

  @override
  String get zhiyuNavReload => '刷新知遇工作台';

  @override
  String get zhiyuNavHome => '回到知遇首页';

  @override
  String get zhiyuFocusFullscreen => '专注阅卷';

  @override
  String get zhiyuExitFullscreen => '退出全屏';

  @override
  String get zhiyuShowBottomBar => '显示底栏';

  @override
  String zhiyuDeepLinkBanner(String batchId) {
    return '已直达新推送批次 #$batchId';
  }

  @override
  String get zhiyuDesktopOfflineNotice => '当前电脑离线，知遇移动工作台仍 24×7 正常直连可用。';

  @override
  String zhiyuBlockedExternal(String host) {
    return '安全拦截：已阻止非授权外链导航（$host）';
  }

  @override
  String get zhiyuNotConfiguredTitle => '尚未配置「知遇」工作台地址';

  @override
  String get zhiyuNotConfiguredBody =>
      '当前开源构建未注入 ZHIYU_WEB_URL 或 AUTH_BASE_URL。请通过 --dart-define 注入知遇移动工作台地址后重新构建。';

  @override
  String get zhiyuLoadFailedTitle => '无法加载知遇工作台';

  @override
  String get recruitingSearchHint => '搜姓名、公司、摘要…';

  @override
  String get recruitingAllJobs => '全部岗位';

  @override
  String get recruitingFilterPending => '待校准';

  @override
  String get recruitingFilterOnlyOriginal => '仅看有原件';

  @override
  String get recruitingFilterAgreed => '已认同';

  @override
  String get recruitingFilterRejected => '不合适';

  @override
  String get recruitingResetFiltersShort => '重置';

  @override
  String get recruitingResetFilters => '重置筛选';

  @override
  String get recruitingRefreshBatches => '刷新批次';

  @override
  String get recruitingDirectBatchTag => '直录';

  @override
  String get recruitingDirectTag => '无轮次直录';

  @override
  String recruitingBatchCount(int count) {
    return '$count 人';
  }

  @override
  String get recruitingNoBasicSummary => '暂无基础摘要信息';

  @override
  String get recruitingAttPdf => 'PDF 原件';

  @override
  String get recruitingAttImage => '图片原件';

  @override
  String get recruitingAttWord => 'Word 原件';

  @override
  String get recruitingAttOnlineOnly => '仅在线简历';

  @override
  String get recruitingDecisionRecommend => '推荐';

  @override
  String get recruitingDecisionReview => '待定';

  @override
  String get recruitingDecisionReject => '淘汰';

  @override
  String get recruitingDecisionUnrated => '未评';

  @override
  String get recruitingBadgeUnknownLocked => '待核实·锁';

  @override
  String get recruitingBadgePushed => '已推知遇';

  @override
  String get recruitingBadgeAgreed => '✓ 认同AI';

  @override
  String get recruitingBadgeRejected => '✕ 不合适';

  @override
  String get recruitingBadgeRescued => '↺ 已捞回';

  @override
  String get recruitingBadgeUncalibrated => '未校准';

  @override
  String get recruitingRevokedTitle => '访问权限已失效（401 / 403）';

  @override
  String get recruitingRevokedBody =>
      '当前手机配对令牌已被吊销或国仪 OneID 会话已过期。为保障候选人简历隐私，已自动清空本机全部临时 PDF 缓存文件。';

  @override
  String get recruitingReauthOneId => '重新通过国仪 OneID 登录';

  @override
  String get recruitingRepairComputer => '前往重新配对电脑';

  @override
  String get recruitingGoZhiyuShort => '去「知遇」';

  @override
  String recruitingOfflineTitle(String name) {
    return '当前电脑「$name」未在线';
  }

  @override
  String get recruitingOfflineBody =>
      '「校准台」实时读取您电脑本地未推知遇的简历与 PDF 原件（公网零落盘）。已推送至知遇的简历与面试官筛选进度不受电脑离线影响，可 24×7 随时查看。';

  @override
  String get recruitingOfflineGoZhiyuCta => '去「知遇」看已推简历（24×7 可用）';

  @override
  String get recruitingReconnect => '重新连接';

  @override
  String get recruitingSwitchComputer => '切换电脑';

  @override
  String get recruitingUpgradeTitle => '请升级电脑端知遇 DSH';

  @override
  String recruitingUpgradeBody(String name) {
    return '当前电脑「$name」的知遇 DSH 版本暂不支持手机校准台子服务。升级桌面端后即可畅用手机看简历、审 PDF 原件与一键推知遇；原有「聊天 / 待处理 / 看板」与「知遇」段均不受影响。';
  }

  @override
  String get recruitingUpgradeGoZhiyuCta => '先去「知遇」查看已推批次';

  @override
  String get recruitingEmptyFilterTitle => '暂无符合条件的候选人';

  @override
  String get recruitingEmptyFilterBody =>
      '当前筛选条件下无匹配简历，可重置筛选条件或下拉刷新同步电脑端最新抓取批次。';

  @override
  String get recruitingEmptyBatchesTitle => '暂无待校准候选人';

  @override
  String get recruitingEmptyBatchesBody => '在电脑端或聊天里让招聘助手抓取简历后，批次会实时出现在这里。';

  @override
  String get detailPrevCandidate => '‹ 上一位';

  @override
  String get detailNextCandidate => '下一位 ›';

  @override
  String detailCalibrationNoteLabel(String note) {
    return '校准备注：$note';
  }

  @override
  String get detailNoOriginalCaption => '暂无本人附件原件（策略 2 门禁：需在电脑端下载核验原件后才可推知遇）';

  @override
  String get detailOriginalFileFallback => '本人简历原件';

  @override
  String get detailShaVerified => '✓ SHA-256 已核验';

  @override
  String get detailViewOriginalCta => '查看原件 ›';

  @override
  String get detailWordNoticeCta => '说明 ›';

  @override
  String get detailAiSectionTitle => 'AI 初筛结论与依据';

  @override
  String get detailCollapseEvidence => '收起 ▴';

  @override
  String detailExpandEvidence(int count) {
    return '展开依据 ($count) ▾';
  }

  @override
  String get detailNoAiSummary => '暂无 AI 初筛摘要。';

  @override
  String detailGapPrefix(String gap) {
    return '⚠ 待核项：$gap';
  }

  @override
  String get detailNotProvided => '未提供';

  @override
  String get resumeSectionBasic => '基本信息与求职意向';

  @override
  String get resumeStructuredBadge => '完整结构化在线简历';

  @override
  String get resumePlainTextBadge => '在线文本简历';

  @override
  String get resumeFieldProfile => '基础画像';

  @override
  String get resumeFieldCityStatus => '城市与状态';

  @override
  String get resumeFieldCompany => '现职单位';

  @override
  String get resumeFieldTitleSalary => '现职与薪资';

  @override
  String get resumeFieldJobWant => '求职意向：';

  @override
  String get resumeSectionEducation => '教育经历';

  @override
  String get resumeSectionWork => '工作经历';

  @override
  String get resumeFullTextHint => '全文不截断';

  @override
  String get resumeSectionProjects => '项目经历';

  @override
  String get resumeSectionSkillsSelf => '专业技能与自我评价';

  @override
  String get resumeSectionRawText => '在线简历正文';

  @override
  String get resumeNoOnlineContent => '暂无在线简历正文。';

  @override
  String get dockAgree => '✓ 认同';

  @override
  String get dockAgreeAi => '✓ 认同AI';

  @override
  String get dockReject => '✕ 不合适';

  @override
  String get dockRescue => '↺ 捞回';

  @override
  String get dockPushReady => '推知遇';

  @override
  String get dockPushLocked => '🔒 推知遇';

  @override
  String get dockPushOpenBatch => '知遇批次 ↗';

  @override
  String get dockPushUnknown => '⚠ 待核实';

  @override
  String get calDefaultAgreeNote => '已认同 AI 初筛结论';

  @override
  String get calDefaultAgreeRejectNote => '已认同 AI 淘汰判定';

  @override
  String get calDefaultRejectNote => '人工标记不合适';

  @override
  String get calDefaultRescueNote => '人工捞回待复核';

  @override
  String get calSyncedRoundToast => '已同步校准结论至电脑端评审轮次';

  @override
  String get calSyncedLedgerToast => '已同步校准结论至电脑端人才库账本';

  @override
  String get pushLockedNoOriginalToast => '策略 2 门禁：需先在电脑端下载核验本人附件原件才可推知遇';

  @override
  String get pushUnknownLockedToast => '推送结果未确认（退出码 4），已锁定防重发，请先在「知遇」核实是否已入库';

  @override
  String get viewerWatermarkDefaultUser => '内部查阅';

  @override
  String get viewerWordProtectLabel => 'Word 防外泄保护';

  @override
  String viewerPageIndicator(int current, int total) {
    return '第 $current / $total 页';
  }

  @override
  String get viewerCache304Badge => '304 秒开';

  @override
  String get viewerSecurityStrip => '沙盒内受控查阅 · 已隐藏系统分享与本地导出';

  @override
  String get viewerCacheTtlBadge => '退后台5分清缓存';

  @override
  String get viewerPrivacyCurtainText => '简历隐私保护中';

  @override
  String get viewerWordUnsupportedTitle => '移动端不支持直接渲染 Word 原件';

  @override
  String viewerWordUnsupportedBody(String filename, String size) {
    return '文件：$filename（$size）\n为严守简历 PII 防外泄基线，App 禁止唤起第三方应用打开原件。请返回查看完整在线简历对照。';
  }

  @override
  String get viewerBackToOnlineResume => '返回在线简历对照';

  @override
  String get viewerTooLargeTitle => '原件超出 30MB 安全上限';

  @override
  String get viewerDownloadFailed => '原件加载失败';

  @override
  String get viewerRetryDownload => '一键重试下载';

  @override
  String get viewerStreamingTitle => '正在流式获取加密原件…';

  @override
  String viewerStreamingProgress(String pct, String loaded) {
    return '加密通道流式加载中 $pct · $loaded';
  }

  @override
  String get viewerCancelDownload => '取消加载';

  @override
  String get viewerRenderFailed => '页面渲染失败';

  @override
  String reasonSheetTitleReject(String name) {
    return '标记「$name」不合适';
  }

  @override
  String reasonSheetTitleRescue(String name) {
    return '捞回「$name」进入复核';
  }

  @override
  String get reasonSheetSubRound => '校准理由将实时写回电脑端评审轮次，用于优化岗位画像';

  @override
  String get reasonSheetSubLedger => '无轮次直录候选人：理由将实时写回电脑端人才库账本';

  @override
  String get reasonQuickChipsLabel => '高频纠偏理由（可多选）';

  @override
  String get reasonRejectIndustry => '行业背景不符';

  @override
  String get reasonRejectExperience => '核心经验不足';

  @override
  String get reasonRejectEducation => '学历/院校不符';

  @override
  String get reasonRejectSalary => '期望薪资偏高';

  @override
  String get reasonRejectLocation => '工作地点不符';

  @override
  String get reasonRejectManagement => '缺精益/跨部门管理';

  @override
  String get reasonRescueTechMatch => '核心技术栈高度匹配';

  @override
  String get reasonRescueTransferable => '跨行业可迁移能力强';

  @override
  String get reasonRescueAiMisread => 'AI 误判学历/年限';

  @override
  String get reasonRescueStrongProjects => '项目含金量高值得面谈';

  @override
  String get reasonCustomLabel => '一句话自定义理由（选填）';

  @override
  String get reasonCustomPlaceholder => '例如：偏研发实施，缺少跨部门推动经历…';

  @override
  String get reasonSaveSyncBtn => '保存并同步至电脑端';

  @override
  String get reasonSubmitWithoutNoteBtn => '不填理由，直接提交';

  @override
  String get pushSheetTitle => '推送至知遇（人工确认）';

  @override
  String get pushSheetSubtitle => '策略 2 门禁：核验原件 + 真实 OneID 面试官 + 幂等防重';

  @override
  String get pushVerifiedOriginalBadge => '✓ 本人附件原件已核验';

  @override
  String get pushAuthRequiredTitle => '电脑端尚未完成知遇 OneID 授权（ZHIYU_AUTH_REQUIRED）';

  @override
  String get pushAuthRequiredBody =>
      '无法检索知遇面试官或推送批次。请先在电脑端知遇 DSH 的「知遇」页完成授权，完成后点击下方重试。';

  @override
  String get pushRetryAuthCheck => '重新检查授权并拉取面试官';

  @override
  String get pushBatchTitleLabel => '知遇批次标题';

  @override
  String get pushReviewersLabel => '选择真实 OneID 面试官（含部门/工号区分同名）';

  @override
  String pushSelectedReviewersCount(int count) {
    return '已选 $count 人';
  }

  @override
  String get pushReviewerSearchHint => '按姓名 / 部门 / 工号检索…';

  @override
  String get pushNoReviewersMatched => '未找到匹配的 OneID 面试官';

  @override
  String get pushRecommendNoteLabel => '推荐理由预览';

  @override
  String get pushConfirmBtn => '确认推送至知遇';

  @override
  String get pushSuccessTitle => '已成功推送至知遇平台';

  @override
  String pushSuccessBody(String name) {
    return '候选人「$name」的本人原件与推荐摘要已入库知遇，并通知所选 OneID 面试官。';
  }

  @override
  String pushSuccessBatchLabel(String batchId) {
    return '知遇批次号：#$batchId';
  }

  @override
  String get pushOpenInZhiyuCta => '在「知遇」查看此批次 →';

  @override
  String get pushContinueCalibrationCta => '继续在「校准台」审阅';

  @override
  String get appUpdateRowTitle => '版本与更新';

  @override
  String get appUpdateChecking => '正在检查更新…';

  @override
  String appUpdateFoundBadge(String version) {
    return '发现 v$version';
  }

  @override
  String appUpdateUpToDate(String version) {
    return '当前已是最新版本 $version';
  }

  @override
  String get appUpdateCheckFailed => '检查更新失败，请稍后重试';

  @override
  String get appUpdateOptionalTitle => '发现新版本';

  @override
  String get appUpdateForceTitle => '需要升级后继续使用';

  @override
  String get appUpdateForceSubtitle => '当前版本过低，请先升级到最新版本。';

  @override
  String appUpdateVersionTransition(String current, String latest) {
    return '$current → $latest';
  }

  @override
  String appUpdateSizeLabel(String size) {
    return '安装包大小：$size';
  }

  @override
  String get appUpdateChangelogTitle => '更新内容';

  @override
  String get appUpdateDefaultChangelog => '包含稳定性优化与问题修复。';

  @override
  String get appUpdateNowBtn => '立即更新';

  @override
  String get appUpdateLaterBtn => '稍后再说';

  @override
  String get appUpdateRetryBtn => '重新尝试';

  @override
  String get appUpdateCancelDownloadBtn => '取消下载';

  @override
  String get appUpdateDownloading => '正在下载安装包…';

  @override
  String get appUpdateVerifying => '正在校验安装包完整性…';

  @override
  String get appUpdatePermissionHint =>
      '请先在系统设置中允许 DSH Bots 安装应用，返回后点击下方「继续安装」即可免重下安装。';

  @override
  String get appUpdateOpenSettingsBtn => '前往系统设置授权';

  @override
  String get appUpdateContinueInstallBtn => '继续安装';

  @override
  String get appUpdateIosOtaHint => '已在后台触发系统安装，若未弹出请点「在 Safari 打开安装页」。';

  @override
  String get appUpdateIosOpenSafariBtn => '在 Safari 打开安装页';

  @override
  String get appUpdateIosTestFlightHint =>
      '已跳转 TestFlight，请在 TestFlight 中点击更新。';

  @override
  String get appUpdateErrorChecksum => '安装包 SHA-256 校验失败，已自动清理损坏文件，请重新尝试。';

  @override
  String get appUpdateErrorNetwork => '网络连接异常，请检查网络后重试。';

  @override
  String get appUpdateErrorInstall => '无法调起系统安装器，请稍后重试。';

  @override
  String get appUpdateErrorLaunch => '无法打开安装链接，请稍后重试。';

  @override
  String appUpdateErrorGeneric(String detail) {
    return '更新失败：$detail';
  }

  @override
  String get appUpdateSignOutEscape => '退出账号';

  @override
  String get pushRecommendedJobLabel => '推荐目标岗位（支持跨岗推荐）';

  @override
  String get pushRecommendedJobHint => '输入或选择在招/已配置岗位…';

  @override
  String get pushCrossJobBadge => '跨岗推荐';

  @override
  String get pushResetOriginalJob => '恢复原岗';

  @override
  String pushCrossJobHint(String from, String to) {
    return '原「$from」→「$to」，将自动新建独立知遇批次并附来源溯源';
  }

  @override
  String get pushTitleManualKept => '已保留手动修改';

  @override
  String get pushJobStatusActive => '在招';

  @override
  String get pushCrossJobAutoNoteHint => '提交时将自动在末尾附加原平台与原岗位溯源备注';

  @override
  String get pushSelectedReviewersEmptyHint => '尚未选择 — 支持连续搜索累加多位面试官共同筛选';

  @override
  String get pushRecentReviewersHeader => '最近常用面试官（可直接多选）';

  @override
  String get pushReviewerSearchGuide => '输入姓名、部门或工号检索（支持连续搜索累加多位）';

  @override
  String get pushClearAllReviewers => '清空';

  @override
  String pushConfirmBtnWithReviewers(int count) {
    return '确认推送至知遇（$count 位面试官）';
  }

  @override
  String get detailTabAttachment => '附件原件';

  @override
  String get detailTabTextAi => '文本与AI';

  @override
  String get detailOnlineOnlyTag => '仅在线简历';

  @override
  String get detailSwitchToTextAi => '查看文本与AI摘要';

  @override
  String get segmentAiPhone => 'AI 电话';

  @override
  String get aiPhoneKpiCalling => '进行中';

  @override
  String get aiPhoneKpiConnected => '已接通';

  @override
  String get aiPhoneKpiUnreached => '未接通';

  @override
  String get aiPhoneFilterAll => '全部';

  @override
  String get aiPhoneFilterCalling => '进行中';

  @override
  String get aiPhoneFilterConnected => '已接通';

  @override
  String get aiPhoneFilterUnreached => '未接通';

  @override
  String get aiPhoneStatusCalling => '拨打中';

  @override
  String get aiPhoneStatusConnected => '已接通';

  @override
  String get aiPhoneStatusUnreached => '未接通';

  @override
  String get aiPhoneStatusUnknown => '待核实';

  @override
  String get aiPhoneStatusFailed => '异常';

  @override
  String get aiPhoneWindowIn => '09:00–21:00 合规时段';

  @override
  String get aiPhoneWindowOut => '21:00–09:00 禁拨';

  @override
  String get aiPhoneEmptyTitle => '暂无北森 AI 外呼记录';

  @override
  String get aiPhoneEmptyBody =>
      '在电脑端北森「AI 电话」或通过 @beisen 发起单人外呼后，挂断结果与结构化摘要将自动同步至此。';

  @override
  String aiPhoneOfflineTitle(String name) {
    return '配对电脑「$name」当前离线';
  }

  @override
  String get aiPhoneOfflineBody =>
      '查看 AI 电话台账与刷新回读需配对电脑在线；旁边「知遇」始终 24×7 独立直连，不受电脑离线影响。';

  @override
  String aiPhoneOfflineLastSynced(String time) {
    return '上次同步：$time';
  }

  @override
  String get aiPhoneOfflineNeverSynced => '上次同步：本次会话尚未同步';

  @override
  String get aiPhoneOfflineGoZhiyuCta => '去「知遇」查看（24×7 可用）';

  @override
  String get aiPhoneOfflineRetryCta => '重试连接电脑';

  @override
  String aiPhoneOfflineCachedHeader(int count) {
    return '上次缓存快照（仅只读浏览 · $count 条）';
  }

  @override
  String get aiPhoneUpgradeTitle => '需升级电脑端知遇 DSH';

  @override
  String aiPhoneUpgradeBody(String name) {
    return '电脑「$name」尚未开放 AI 电话回读接口，请升级电脑端 DSH 后即可在手机端查阅通话摘要。';
  }

  @override
  String get aiPhoneDetailTitle => '外呼详情';

  @override
  String get aiPhoneRefreshReadback => '刷新回读';

  @override
  String get aiPhoneFollowUpBeisen => '去 @beisen 跟进';

  @override
  String get aiPhoneReadbackCacheHit => '命中 GetTaskHistoryV2 历史缓存 · 0 写入（0 重拨）';

  @override
  String get aiPhoneReadbackPulled => '已完成最新回执拉取（0 重拨）';

  @override
  String aiPhoneReadbackFailed(String detail) {
    return '刷新回读失败：$detail';
  }

  @override
  String get aiPhoneSlotMismatchTitle => '回读时段与预检选项不一致 · 请 HR 核实';

  @override
  String get aiPhoneSlotMatchedBadge => '已核对与预检时段一致';

  @override
  String get aiPhoneCallingBannerTitle =>
      'AIRecruiter 外呼进行中 · 每 12 秒纯只读轮询（0 重拨）';

  @override
  String get aiPhoneCallingBannerBody =>
      '通话结束后将自动回读摘要并推送至 @beisen；结束前不虚构时长与摘要。';

  @override
  String get aiPhoneUnknownBannerTitle => '状态待核实（outcome_unknown）· 已锁死防重拨';

  @override
  String get aiPhoneUnknownBannerBody => '为防重复拨打已禁止重试，请点击下方「刷新回读」执行纯只读对账。';

  @override
  String get aiPhoneUnreachedBannerTitle => '候选人未接通 · 0 自动重拨保障';

  @override
  String get aiPhoneUnreachedBannerBody =>
      '系统绝不自动重拨；如需换时段再联系，请点右下角去 @beisen 确认跟进。';

  @override
  String get aiPhoneSummaryTitle => 'AI 通话结构化摘要';

  @override
  String get aiPhoneSummaryEmpty => '暂未拉取到通话摘要正文，可点击下方「刷新回读」纯只读拉取北森回执。';

  @override
  String get aiPhoneCitationsTitle => '对话溯源引文';

  @override
  String get aiPhoneAuditTitle => '只读审计与防重轨迹（严格 1 次 · 0 重试）';

  @override
  String get aiPhonePushedToBeisenBadge => '已自动回读并推送至 @beisen';

  @override
  String get aiPhoneBotMissingFallback => '未找到 @beisen，已为你转至 @zp 聊天预填跟进内容。';

  @override
  String get aiPhoneNoChatBotAvailable =>
      '当前电脑未找到 @beisen 或 @zp，请先在聊天页检查 Bot 列表。';

  @override
  String get recruitingZhiyuInterview => '知遇·约面';

  @override
  String get recruitingZhiyuReject => '知遇·不合适';

  @override
  String get recruitingZhiyuHold => '知遇·待定';

  @override
  String get recruitingZhiyuPending => '知遇·待筛';

  @override
  String get recruitingZhiyuCardTitle => '知遇业务筛选';

  @override
  String get recruitingZhiyuNoNote => '暂未填写评语';

  @override
  String get recruitingZhiyuPendingHint => '等待业务面试官在知遇端完成筛选';

  @override
  String get recruitingZhiyuRefreshTooltip => '刷新知遇业务筛选结果';

  @override
  String get recruitingZhiyuSyncing => '正在同步知遇结果…';

  @override
  String get recruitingZhiyuDegradedAuth => '电脑端知遇登录态已过期，已展示本地缓存结果';

  @override
  String get recruitingZhiyuDegradedOffline => '知遇网络暂不可达，已展示上次缓存结果';

  @override
  String get recruitingZhiyuOpenBatch => '在「知遇」查看原批次';

  @override
  String recruitingOfflineCachedSnapshotToggle(int count) {
    return '查看上次缓存快照（只读 · $count 人）';
  }

  @override
  String get recruitingOfflineCachedSnapshotHide => '收起缓存快照';

  @override
  String recruitingOfflineLastSynced(String time) {
    return '上次同步：$time';
  }

  @override
  String get recruitingAllAccounts => '全部账号';

  @override
  String get recruitingPrimaryAccountFallback => '主账号';

  @override
  String get recruitingAccountLoggedOut => '未登录';

  @override
  String recruitingAccountLoggedOutEmptyTitle(String account) {
    return '$account 尚未登录';
  }

  @override
  String get recruitingAccountLoggedOutEmptyBody =>
      '该账号槽位当前未登录，请前往电脑端知遇 DSH 对应平台页签完成扫码登录后再同步简历。';

  @override
  String get jobPromptsTitle => '岗位筛选条件';

  @override
  String get jobPromptsEntryManage => '管理';

  @override
  String jobPromptsEntryNeedsAttention(int count) {
    return '$count 个在招岗需补齐';
  }

  @override
  String get jobPromptsEntryAllReady => '在招岗标准已全部达标';

  @override
  String jobPromptsEntryDirectJump(String job, String status) {
    return '直达「$job」· $status';
  }

  @override
  String get jobPromptsEntryAllLink => '全部';

  @override
  String get jobPromptsEntryLegacyHint => '电脑端插件需升级';

  @override
  String get jobPromptsEntryOfflineHint => '电脑未在线 · 只读快照';

  @override
  String get jobPromptsSearchHint => '搜岗位名称、检索词…';

  @override
  String get jobPromptsFilterAll => '全部';

  @override
  String get jobPromptsFilterNeedsAttention => '需补齐';

  @override
  String get jobPromptsFilterCalibrating => '校准中';

  @override
  String get jobPromptsFilterCalibrated => '已定稿';

  @override
  String get jobPromptsFilterOffline => '已下架';

  @override
  String get jobPromptsAllPlatforms => '全部平台';

  @override
  String get jobPromptsStatusMissing => '未建标';

  @override
  String get jobPromptsStatusDraft => '草稿';

  @override
  String get jobPromptsStatusCalibrating => '校准中';

  @override
  String get jobPromptsStatusCalibrated => '已定稿';

  @override
  String get jobPromptsLifecycleActive => '在招';

  @override
  String get jobPromptsLifecycleOffline => '已下架';

  @override
  String get jobPromptsLifecycleUnknown => '未知';

  @override
  String jobPromptsQualityOk(int chars) {
    return '已达标 · $chars 有效字';
  }

  @override
  String get jobPromptsQualityMissing => '缺标准 · 主动寻源已暂停';

  @override
  String jobPromptsQualityIncomplete(int chars) {
    return '残缺 · $chars/200 字';
  }

  @override
  String get jobPromptsConflictBadge => '存在重名冲突 · 请在电脑端合并';

  @override
  String get jobPromptsAutoPushBadge => '自动推知遇';

  @override
  String jobPromptsAutoPushReadOnlyBanner(int count) {
    return '自动推知遇已开启（绑定 $count 位面试官）· 复杂配置请前往电脑端修改';
  }

  @override
  String jobPromptsFeedbackReadyTag(int count) {
    return 'AI 建议 · $count 条纠偏';
  }

  @override
  String jobPromptsOfflineBanner(String time) {
    return '电脑未在线 · 只读快照（上次同步 $time）· 仅可查看不可修改';
  }

  @override
  String get jobPromptsOfflineBannerNoTime => '电脑未在线 · 只读快照 · 仅可查看不可修改';

  @override
  String get jobPromptsUpgradeTitle => '电脑端插件需升级';

  @override
  String jobPromptsUpgradeBody(String name) {
    return '当前电脑「$name」的招聘插件尚未支持手机端编辑岗位筛选条件，请升级电脑端插件后重试。原有看简历、校准打标与 24×7 知遇不受影响。';
  }

  @override
  String get jobPromptsEmptyTitle => '暂无匹配的岗位筛选条件';

  @override
  String get jobPromptsEmptyBody => '请调整筛选条件，或先在电脑端同步在招岗位后再来管理。';

  @override
  String get jobPromptsHistoryBtn => '历史';

  @override
  String get jobPromptsQualityGateReady => '已达标 · 可定稿';

  @override
  String get jobPromptsQualityGateIncomplete => '未达定稿门槛';

  @override
  String get jobPromptsQualityGateMissing => '缺筛选标准';

  @override
  String jobPromptsCheckChars(int chars) {
    return '有效字 $chars/200';
  }

  @override
  String get jobPromptsCheckCore => '核心要求';

  @override
  String get jobPromptsCheckExcl => '排除红线';

  @override
  String get jobPromptsPromptSectionTitle => '主筛选标准正文';

  @override
  String get jobPromptsPromptPlaceholder =>
      '填写该岗位的核心硬门槛、可迁移背景、优先加分项与明确排除红线（完整标准不少于 200 有效字）…';

  @override
  String get jobPromptsHideKeyboard => '收起键盘';

  @override
  String get jobPromptsKeywordsSectionTitle => '各开放平台补充检索词';

  @override
  String jobPromptsKeywordsConfiguredCount(int configured, int total) {
    return '已配置 $configured/$total 开放平台';
  }

  @override
  String get jobPromptsKeywordsHint => '顿号或逗号分隔（最多 30 词）';

  @override
  String get jobPromptsZhilianHint => '每词独立单短词，如：低温、超导、C/C++、STM32';

  @override
  String jobPromptsZhilianWarn(int count) {
    return '智联单次搜索仅认 1 个独立经验短词，检测到 $count 条多词或学历/城市泛词。';
  }

  @override
  String jobPromptsZhilianCleanBtn(int count) {
    return '一键拆分为 $count 个单短词';
  }

  @override
  String get jobPromptsExcludedTitle => '硬排除公司（选填）';

  @override
  String jobPromptsExcludedCount(int count) {
    return '已设 $count/50 项';
  }

  @override
  String get jobPromptsExcludedHint => '输入排除公司名称（至少 2 字）';

  @override
  String get jobPromptsExcludedAdd => '添加';

  @override
  String get jobPromptsDockAiRefine => 'AI 优化';

  @override
  String get jobPromptsDockSave => '存草稿';

  @override
  String get jobPromptsDockFinalize => '一键定稿';

  @override
  String get jobPromptsDockHandoff => '移交 @zp';

  @override
  String get jobPromptsOfflineDockNote => '电脑离线 · 仅可只读浏览';

  @override
  String get jobPromptsLeaveTitle => '放弃未保存的修改？';

  @override
  String get jobPromptsLeaveBody => '当前岗位的筛选条件有未保存修改，直接离开将丢失本次编辑。';

  @override
  String get jobPromptsLeaveContinue => '继续编辑';

  @override
  String get jobPromptsLeaveSave => '先存草稿';

  @override
  String get jobPromptsLeaveDiscard => '放弃修改';

  @override
  String get jobPromptsShrinkTitle => '完整标准保护拦截';

  @override
  String jobPromptsShrinkBody(int existing, int incoming) {
    return '原完整标准共 $existing 有效字，本次仅 $incoming 有效字（不足 200 字或丢失核心要求/排除红线）。建议保留原门槛后再增量修改。';
  }

  @override
  String get jobPromptsShrinkKeepEditing => '继续补充完整';

  @override
  String get jobPromptsShrinkConfirm => '确认精简重写';

  @override
  String get jobPromptsIncompleteTitle => '未达到定稿完整度门槛';

  @override
  String get jobPromptsIncompleteReturn => '返回补齐';

  @override
  String jobPromptsConflictTitle(int current) {
    return '检测到版本冲突（最新版 v$current）';
  }

  @override
  String jobPromptsConflictBody(int current, int expected) {
    return '电脑端或其他入口已将本岗位更新至 v$current，当前手机端基于 v$expected 编辑。你可以复制本地草稿并加载最新版，或以手机端覆盖生成新版本（电脑端 v$current 会留存历史记录，随时可一键回滚）。';
  }

  @override
  String jobPromptsConflictLoadLatest(int current) {
    return '复制本地草稿并加载 v$current';
  }

  @override
  String jobPromptsConflictOverwrite(int current) {
    return '仍以手机端覆盖保存（原 v$current 留存历史）';
  }

  @override
  String jobPromptsFinalizeSuccessTitle(int version) {
    return '已定稿为 v$version';
  }

  @override
  String get jobPromptsFinalizeSuccessBody =>
      '新标准已生效（电脑端自动推知遇配置已无损保留）。可一键切回 @zp 聊天框预填常态寻聘口令，核对后手动发送。';

  @override
  String get jobPromptsFinalizeGoZp => '去 @zp 按新标准寻聘';

  @override
  String get jobPromptsFinalizeStay => '留在当前页';

  @override
  String get jobPromptsZpMissingFallback => '当前电脑未找到 @zp，请先在聊天页检查 Bot 列表。';

  @override
  String get jobPromptsAiBadge => 'AI 建议';

  @override
  String get jobPromptsAiTitle => 'AI 纠偏优化';

  @override
  String get jobPromptsAiScopeNote => '仅使用本岗位当前账号样本（已自动隔离其他账号与岗位）。';

  @override
  String jobPromptsAiSampleSummary(int total, int selected) {
    return '全量 $total 条 · 本次送审前 $selected 条（上限 20）';
  }

  @override
  String get jobPromptsAiSampleEmpty =>
      '本岗位暂无纠偏样本；请先在校准台审阅至少 1 位候选人，或在下方输入一句补充优化方向。';

  @override
  String get jobPromptsAiExtraHintLabel => '补充优化方向（选填）';

  @override
  String get jobPromptsAiExtraHintPlaceholder => '例如：必须具备独立量产项目经验，排除纯业务应用层背景…';

  @override
  String get jobPromptsAiGenerateBtn => '生成 AI 修订建议与 Diff';

  @override
  String get jobPromptsAiGenerating => '正在生成修订建议与 Diff…';

  @override
  String get jobPromptsAiPreviewNotice => '仅作预览，未点击下方确认前绝不会修改现有标准。';

  @override
  String get jobPromptsAiMergeKeywords => '同步合并建议的开放平台检索词';

  @override
  String get jobPromptsAiTabDiff => '逐行 Diff 对比';

  @override
  String get jobPromptsAiTabEdit => '微调终稿正文';

  @override
  String get jobPromptsAiDiscard => '放弃';

  @override
  String get jobPromptsAiApplyDraft => '采纳存草稿';

  @override
  String get jobPromptsAiApplyFinalize => '采纳并定稿';

  @override
  String get jobPromptsAiNoInputError => '请先在校准台审阅至少 1 位候选人，或填写一句补充优化方向。';

  @override
  String get jobPromptsAiFailedHint => '原筛选条件与已填补充说明均未受影响。';

  @override
  String get jobPromptsHistoryTitle => '版本历史（最近 15 版）';

  @override
  String get jobPromptsHistoryEmpty => '暂无修订快照；保存或采纳 Diff 后会自动记录历史版本。';

  @override
  String get jobPromptsHistoryCurrent => '当前版本';

  @override
  String get jobPromptsHistoryRollbackBtn => '回滚至此版本';

  @override
  String jobPromptsHistoryRollbackConfirmTitle(int version) {
    return '确认回滚至 v$version？';
  }

  @override
  String jobPromptsHistoryRollbackConfirmBody(int version, int next) {
    return '将无损生成新版本 v$next（恢复 v$version 正文与开放平台检索词），当前版本仍保留在历史记录中可随时切回。';
  }

  @override
  String jobPromptsSavedToast(int version) {
    return '已保存筛选条件 v$version';
  }

  @override
  String jobPromptsRolledBackToast(int target, int next) {
    return '已无损回滚至 v$target（生成新版本 v$next）';
  }

  @override
  String recruitingLoadMoreBatches(int remaining) {
    return '加载更多历史批次（还有 $remaining 批）';
  }

  @override
  String get recruitingLoadingMore => '正在加载更多批次…';

  @override
  String recruitingAllBatchesLoaded(int total) {
    return '已展示全部 $total 个批次';
  }

  @override
  String get jobPromptsLoadingDetail => '正在加载筛选标准详情…';
}
