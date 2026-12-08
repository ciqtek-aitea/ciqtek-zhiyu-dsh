// The demo computer's content: a made-up founder's team at work on an app called Brewlog, answered on the phone itself,
// so the app can be tried (and reviewed) without a computer of one's own. Its words follow the phone's language; its
// times are relative to the moment it is made. The answers have the shapes the plugin's routes give (index.js).
import '../core/clock.dart';
import '../core/json.dart';

class DemoWorld {
  DemoWorld({required this.zh, required this.catalog, required this.templates, DateTime? now}) : now = now ?? appNow() {
    _build();
  }

  final bool zh;

  /// `GET catalog` and `GET teams` as a real Bots answers them (assets/demo).
  final Map<String, Object?> catalog;
  final List<Object?> templates;
  final DateTime now;

  static const atlas = 'bot-demo-atlas';
  static const compass = 'bot-demo-compass';
  static const forge = 'bot-demo-forge';
  static const echo = 'bot-demo-echo';
  static const harbor = 'bot-demo-harbor';
  static const ledger = 'bot-demo-ledger';
  static const project = 'pj-demo-brew';

  String t(String en, String zhText) => zh ? zhText : en;

  int ago({int days = 0, int hours = 0, int minutes = 0}) => now.subtract(Duration(days: days, hours: hours, minutes: minutes)).millisecondsSinceEpoch;

  int get nowMs => now.millisecondsSinceEpoch;

  /// [h]:[m] on the story's day less [daysBack]. The story's day is today once its morning is over (its last event
  /// today is at 9:20), else yesterday, so its morning has always happened.
  int clock(int daysBack, int h, int m) {
    final day = now.isAfter(DateTime(now.year, now.month, now.day, 9, 30)) ? now : now.subtract(const Duration(days: 1));
    return DateTime(day.year, day.month, day.day - daysBack, h, m).millisecondsSinceEpoch;
  }

  /// Bumped on every change: the state's `version`.
  int version = 1;

  final Map<String, Map<String, Object?>> bots = {};
  final List<String> order = [atlas, compass, forge, echo, harbor, ledger];
  final List<Map<String, Object?>> apps = [];
  final List<Map<String, Object?>> messages = [];
  final Map<String, Map<String, Object?>> tickets = {};
  final List<Map<String, Object?>> needs = [];
  final List<Map<String, Object?>> asks = [];
  final Map<String, List<Map<String, Object?>>> schedules = {};
  final Map<String, List<Map<String, Object?>>> notes = {};
  final Map<String, List<Map<String, Object?>>> journal = {};
  late final Map<String, Object?> settings;

  int _seq = 0;
  String newId(String prefix) => '$prefix-demo-${++_seq}';

  // ---- the team

  void _build() {
    _bots();
    _apps();
    _tickets();
    _needs();
    _asks();
    _messages();
    _schedules();
    _memory();
    settings = {
      'dispatcher': 'router',
      'tickets': {'maxWorking': 4, 'stallMinutes': 20, 'archiveHours': 24},
      'topics': {'idleHours': 6, 'maxContextK': 128},
      'memory': {'auto': true, 'model': null, 'dream': true, 'dreamTime': '03:00'},
      'prices': <String, Object?>{},
      'codex': {'sync': false, 'route': false},
      'display': {'botMessages': 'line'},
    };
  }

  void _bots() {
    Map<String, Object?> bot(
      String id, {
      required String name,
      required String handle,
      required String initials,
      required String color,
      required String bio,
      required String persona,
      bool dispatcher = false,
      bool lead = false,
      List<Map<String, Object?>> skills = const [],
      int usageToday = 0,
      int memoryNotes = 0,
    }) =>
        {
          'id': id,
          'name': name,
          'handle': handle,
          'role': dispatcher ? 'primary' : 'bot',
          'avatar': {'kind': 'initials', 'text': initials, 'color': color},
          'bio': bio,
          'persona': persona,
          'skills': skills,
          'connections': <Object?>[],
          'apps': <Object?>[],
          'tools': {'deny': <String>[]},
          'model': null,
          'sessionId': 'session-demo-$handle',
          'createdAt': ago(days: 12),
          'updatedAt': ago(days: 2),
          'createdBy': 'user',
          if (!dispatcher) 'team': 'opc',
          if (lead) 'lead': true,
          'initials': initials,
          'status': 'idle',
          'appIssues': <String, Object?>{},
          'channels': <String, Object?>{},
          'topic': {'startedAt': ago(hours: 20), 'tasks': 3, 'context': 41000},
          'usageToday': usageToday,
          'memoryNotes': memoryNotes,
          'tickets': {'working': 0, 'question': 0, 'stalled': 0, 'queued': 0},
          'asking': 0,
        };
    Map<String, Object?> skill(String name, String source, String description) =>
        {'id': name, 'name': name, 'description': description, 'source': source, 'enabled': true};

    bots[atlas] = bot(
      atlas,
      name: 'Atlas',
      handle: 'atlas',
      initials: 'AT',
      color: '#4d6bfe',
      dispatcher: true,
      bio: t('Dispatcher: plans the work, hands it to the right bot, and keeps the schedule.', '调度员：拆解、分派、排期。'),
      persona: t(
        'Calm, organised and brief. You turn vague requests into clear plans, delegate to specialists, follow up, and report back with a short summary.',
        '沉稳、有条理、话少。把模糊的请求变成清楚的计划，交给对口的同事，跟进，最后用几句话汇报。',
      ),
      usageToday: 128000,
      memoryNotes: 6,
    );
    bots[compass] = bot(
      compass,
      name: t('Compass', 'Compass 运营'),
      handle: 'compass',
      initials: 'CO',
      color: '#7c5cff',
      lead: true,
      bio: t('Operations lead: keeps the week\'s plan, hands the work to the four, follows up, reports once.', '运营负责人：定本周计划，把活分给另外四位，跟进卡点，统一汇报。'),
      persona: t(
        'You are Compass, the operations lead of a one-person company; the founder is the user. You keep plan.md, split what the founder wants into pieces for Forge, Echo, Harbor and Ledger, follow up, and bring the founder only what only they can decide.',
        '你是 Compass，一人公司的运营负责人；创始人就是用户。你维护 plan.md，把创始人想要的东西拆给 Forge、Echo、Harbor 和 Ledger，跟进卡点，只把需要创始人拍板的事交给创始人。',
      ),
      usageToday: 64000,
      memoryNotes: 4,
    );
    bots[forge] = bot(
      forge,
      name: t('Forge', 'Forge 工程师'),
      handle: 'forge',
      initials: 'FO',
      color: '#0f766e',
      bio: t('Product engineer: builds features, fixes bugs, reviews and ships.', '产品工程师：开发功能、修 bug、自审并上线。'),
      persona: t(
        'You are Forge, the product engineer. Small, tested changes; you say what you changed and how you checked it.',
        '你是 Forge，产品工程师。改动要小、要有测试；做完说清楚改了什么、怎么验证的。',
      ),
      skills: [skill('webapp-testing', 'import', t('Test web apps in a real browser.', '在真浏览器里测试网页应用。'))],
      usageToday: 412000,
      memoryNotes: 5,
    );
    bots[echo] = bot(
      echo,
      name: t('Echo', 'Echo 增长'),
      handle: 'echo',
      initials: 'EC',
      color: '#db2777',
      bio: t('Growth & content: research, posts, articles, launch copy, what people are saying.', '增长与内容：调研、发帖、写文章、发布文案，盯舆论。'),
      persona: t('You are Echo: growth and content. Plain words, real numbers, no hype.', '你是 Echo，负责增长与内容。话要实在，数字要真，不吹。'),
      skills: [skill('office-docx', 'dsh', t('Create and edit Word documents.', '创建和编辑 Word 文档。'))],
      usageToday: 96000,
      memoryNotes: 3,
    );
    bots[harbor] = bot(
      harbor,
      name: t('Harbor', 'Harbor 客户'),
      handle: 'harbor',
      initials: 'HA',
      color: '#2563eb',
      bio: t('Customers & sales: inbox, replies, follow-ups, CRM, feedback.', '客户与销售：收件箱、回复、跟进、CRM、反馈整理。'),
      persona: t('You are Harbor: customers. Friendly and short; nothing goes out without the founder\'s OK.', '你是 Harbor，负责客户。友好、简短；没有创始人点头，不往外发任何东西。'),
      usageToday: 38000,
      memoryNotes: 2,
    );
    bots[ledger] = bot(
      ledger,
      name: t('Ledger', 'Ledger 财务'),
      handle: 'ledger',
      initials: 'LE',
      color: '#ca8a04',
      bio: t('Finance & ops: revenue, invoices, spend, monthly numbers.', '财务与运营：收入、发票、支出、月度数据。'),
      persona: t('You are Ledger: the money. Every number has a source; you flag what looks off.', '你是 Ledger，管钱。每个数字都有出处；看着不对的地方要指出来。'),
      skills: [skill('office-xlsx', 'dsh', t('Create and edit spreadsheets.', '创建和编辑表格。'))],
      usageToday: 21000,
      memoryNotes: 2,
    );
  }

  void _apps() {
    Map<String, Object?> app(String id, String template, String name, String server, String key, List<String> usedBy) => {
          'id': id,
          'template': template,
          'name': name,
          'serverName': server,
          'values': {key: '••••••••'},
          'config': <String, Object?>{},
          'issue': '',
          'usedBy': usedBy,
        };
    apps
      ..add(app('app-demo-github', 'github', 'GitHub', 'github', 'GITHUB_TOKEN', [forge]))
      ..add(app('app-demo-stripe', 'stripe', t('Stripe', 'Stripe 收款'), 'stripe', 'STRIPE_SECRET_KEY', [ledger]))
      ..add(app('app-demo-notion', 'notion', 'Notion', 'notion', 'NOTION_TOKEN', [compass, echo]));
    for (final a in apps) {
      for (final b in jStrings(a['usedBy'])) {
        (bots[b]!['connections'] as List).add({'app': a['id']});
        (bots[b]!['apps'] as List).add({for (final k in ['id', 'template', 'name', 'serverName', 'values', 'config']) k: a[k], 'enabled': true});
      }
    }
  }

  // ---- work: tasks, cards, questions

  static const t1 = 'tk-demo-login', t2 = 'tk-demo-post', t3 = 'tk-demo-inbox', t4 = 'tk-demo-plan';
  static const t5 = 'tk-demo-books', t6 = 'tk-demo-yearly', t7 = 'tk-demo-pricing';

  void _tickets() {
    void add(
      String id, {
      required String title,
      required String botId,
      required String stage,
      required String text,
      required int createdAt,
      String requester = atlas,
      String via = '',
      List<Map<String, Object?>> reports = const [],
      Map<String, Object?>? activity,
      bool asking = false,
      bool approval = false,
      int tokens = 0,
      int calls = 0,
      double cost = 0,
      int? endedAt,
    }) {
      final updated = reports.isEmpty ? createdAt : jMs(reports.last['at']);
      final running = stage == 'working' && !asking;
      tickets[id] = {
        'id': id,
        'title': title,
        'botId': botId,
        'stage': stage,
        'requester': requester.isEmpty ? {'kind': 'user'} : {'kind': 'bot', 'botId': requester},
        if (via.isNotEmpty) 'via': via,
        if (asking) 'asking': true,
        if (approval) 'askingApproval': true,
        'activity': ?activity,
        'createdAt': createdAt,
        'updatedAt': endedAt ?? updated,
        if (reports.isNotEmpty) 'lastReport': {'status': reports.last['status'], 'preview': _preview(jStr(reports.last['text']))},
        'text': text,
        'children': <String>[],
        'origin': {if (via.isNotEmpty) 'via': via},
        'startedAt': createdAt + 20000,
        if (endedAt != null) 'ended': {'at': endedAt, 'outcome': stage == 'done' ? 'done' : 'stopped', 'by': 'bot'},
        'reports': reports,
        'threads': <Object?>[],
        'runs': [
          {
            'id': 'run-$id',
            'trigger': 'ticket',
            'title': title,
            'start': createdAt + 20000,
            'end': endedAt ?? 0,
            'status': endedAt == null ? 'running' : 'done',
            'tokens': tokens,
            'calls': calls,
            'cost': {'USD': cost},
          },
        ],
        'usage': {'tokens': tokens, 'calls': calls, 'cost': {'USD': cost}},
        'sessionId': 'session-demo-$id',
        'running': running,
      };
    }

    Map<String, Object?> report(int at, String status, String text) => {'at': at, 'status': status, 'text': text};

    add(
      t1,
      title: t('BL-1 Blank screen after signing in on iOS', 'BL-1 iOS 登录后白屏'),
      botId: forge,
      stage: 'working',
      createdAt: clock(1, 21, 41),
      text: t(
        'BL-1: on iOS 17 the app shows a blank screen right after signing in; steps to reproduce are on the card. Fix it, then run the UI tests once.',
        'BL-1：iOS 17 上登录后直接白屏，复现步骤在卡片里。修好后跑一遍 UI 测试。',
      ),
      reports: [
        report(
          clock(0, 8, 50),
          'progress',
          t(
            'Found it: the token refresh and the home screen\'s first request start together, so the home screen gets the old token. Making them run one after the other.',
            '找到原因了：刷新 token 和首页的第一个请求同时发出，首页拿到的是旧 token。正在改成先刷新、再请求。',
          ),
        ),
      ],
      activity: {'kind': 'tool', 'tool': 'bash', 'detail': 'xcodebuild test -scheme Brewlog', 'startedAt': ago(minutes: 4), 'stepAt': ago(minutes: 1), 'steps': 23},
      tokens: 312000,
      calls: 41,
      cost: 0.083,
    );
    add(
      t2,
      title: t('BL-2 The 2.0 launch post', 'BL-2 2.0 发布公告'),
      botId: echo,
      stage: 'working',
      createdAt: clock(1, 21, 41),
      text: t('BL-2: write the 2.0 launch post. Lead with offline logging and the yearly plan.', 'BL-2：写 2.0 的发布公告，重点讲离线记录和年付。'),
      activity: {'kind': 'writing', 'startedAt': ago(minutes: 6), 'stepAt': ago(minutes: 1), 'steps': 9},
      tokens: 88000,
      calls: 12,
      cost: 0.021,
    );
    add(
      t3,
      title: t('Answer this week\'s customer emails', '回复本周的客户邮件'),
      botId: harbor,
      stage: 'working',
      requester: compass,
      via: 'schedule',
      createdAt: clock(0, 8, 30),
      text: t('Inbox sweep: go through the new customer emails and draft replies.', '收件箱巡检：过一遍新的客户邮件，起草回复。'),
      asking: true,
      approval: true,
      tokens: 46000,
      calls: 7,
      cost: 0.011,
    );
    add(
      t4,
      title: t('BL-3 Plan the launch week', 'BL-3 排下周的发布计划'),
      botId: compass,
      stage: 'question',
      createdAt: clock(1, 21, 41),
      text: t('BL-3: plan next week\'s launch. The launch day is the founder\'s call.', 'BL-3：排下周的发布计划，发布日需要创始人拍板。'),
      reports: [
        report(
          clock(0, 9, 5),
          'question',
          t(
            'The plan is ready apart from the day. Tuesday leaves Monday for regression tests; Thursday gives the post and screenshots more room. Which day?',
            '计划排好了，就差发布日。周二的话，周一可以留给回归测试；周四的话，公告和截图更从容。定哪天？',
          ),
        ),
      ],
      asking: true,
      tokens: 52000,
      calls: 9,
      cost: 0.012,
    );
    add(
      t5,
      title: t('November revenue and spend', '整理 11 月收入和支出'),
      botId: ledger,
      stage: 'done',
      requester: '',
      createdAt: clock(1, 19, 30),
      text: t('Put November\'s revenue, refunds and spend in finance.xlsx and tell me what changed.', '把 11 月的收入、退款和支出整理进 finance.xlsx，告诉我有什么变化。'),
      reports: [report(clock(1, 20, 40), 'done', _booksReport())],
      tokens: 71000,
      calls: 10,
      cost: 0.016,
      endedAt: clock(1, 20, 40),
    );
    add(
      t6,
      title: t('BL-4 A yearly option on the plans page', 'BL-4 订阅页加年付选项'),
      botId: forge,
      stage: 'done',
      createdAt: clock(2, 10, 15),
      text: t('BL-4: add a yearly plan next to the monthly one on the plans page.', 'BL-4：在订阅页的月付旁边加上年付。'),
      reports: [
        report(
          clock(1, 16, 30),
          'done',
          t(
            'The yearly plan is live: ¥98 a year next to ¥12 a month, with "2 months free" under it. Merged to main; unit and UI tests pass. Stripe has the new price.',
            '年付上线了：月付 ¥12 旁边加了年付 ¥98，下面写着「相当于送 2 个月」。已合并到 main，单元测试和 UI 测试都过了；Stripe 里也建好了新价格。',
          ),
        ),
      ],
      tokens: 268000,
      calls: 37,
      cost: 0.069,
      endedAt: clock(1, 16, 30),
    );
    add(
      t7,
      title: t('GR-1 What do others charge?', 'GR-1 竞品定价调研'),
      botId: echo,
      stage: 'done',
      createdAt: clock(3, 14, 0),
      text: t('GR-1: what do the five closest apps charge, monthly and yearly?', 'GR-1：最接近的五个 App 月付、年付各收多少？'),
      reports: [
        report(
          clock(3, 17, 20),
          'done',
          t(
            'Of the five, four charge \$2–3 a month; all five offer a yearly plan at 30–40% off. Nobody charges for offline logging. Table in pricing.md.',
            '五个里有四个月付 ¥12–20；五个都有年付，折扣在 6–7 折。没有一家对离线记录单独收费。对比表在 pricing.md。',
          ),
        ),
      ],
      tokens: 154000,
      calls: 22,
      cost: 0.034,
      endedAt: clock(3, 17, 20),
    );
    for (final id in [t1, t2, t3, t4]) {
      final b = bots[jStr(tickets[id]!['botId'])]!;
      final counts = jMap(b['tickets']);
      final stage = jStr(tickets[id]!['stage']);
      counts[stage == 'question' ? 'question' : 'working'] = jInt(counts[stage == 'question' ? 'question' : 'working']) + 1;
      b['tickets'] = counts;
    }
    bots[forge]!
      ..['status'] = 'running'
      ..['activity'] = tickets[t1]!['activity'];
    bots[echo]!
      ..['status'] = 'running'
      ..['activity'] = tickets[t2]!['activity'];
  }

  String _booksReport() => zh
      ? '11 月的账整理好了：\n\n| 项目 | 金额 |\n|---|---:|\n| 订阅收入 | ¥18,420 |\n| 退款 | −¥356 |\n| 服务器和工具 | −¥2,140 |\n| **净收入** | **¥15,924** |\n\n比 10 月多 12%，多出来的主要是年付。有一笔 ¥199 的退款没有对应订单，我标在表里了，你看一下。'
      : 'November is in:\n\n| | Amount |\n|---|---:|\n| Subscriptions | \$2,610 |\n| Refunds | −\$48 |\n| Servers and tools | −\$305 |\n| **Net** | **\$2,257** |\n\nUp 12% on October, mostly from yearly plans. One \$29 refund has no order behind it; it is flagged in the sheet for you.';

  static String _preview(String text) {
    final one = text.replaceAll(RegExp(r'\s+'), ' ').trim();
    return one.length <= 160 ? one : '${one.substring(0, 157)}…';
  }

  void _needs() {
    void add(
      String id, {
      required String title,
      required String status,
      String ref = '',
      int number = 0,
      List<String> ticketIds = const [],
      String description = '',
      required int createdAt,
      List<Map<String, Object?>> after = const [],
      String said = '',
      String saidTo = atlas,
    }) {
      needs.add({
        'id': id,
        'title': title,
        if (ref.isNotEmpty) ...{'ref': ref, 'projectId': project, 'number': number},
        if (after.isNotEmpty) 'after': after,
        'status': status,
        'description': description,
        'tickets': ticketIds,
        'createdAt': createdAt,
        // What the person said that made the card (the panel's "In your words").
        if (said.isNotEmpty) 'asks': [{'at': createdAt - 60000, 'text': said, 'via': 'chat', 'from': saidTo}],
      });
    }

    add('nd-demo-1', ref: 'BL-1', number: 1, title: t('Blank screen after signing in on iOS', 'iOS 登录后白屏'), status: 'working', ticketIds: [t1], createdAt: clock(1, 21, 41), said: launchAsk,
        description: t('iPhone 15, iOS 17.5: sign in with Apple, the screen stays white. Pulling down shows the home screen.', 'iPhone 15、iOS 17.5：用 Apple 登录后屏幕一直是白的，下拉一下才出现首页。'));
    add('nd-demo-2', ref: 'BL-2', number: 2, title: t('The 2.0 launch post', '2.0 发布公告'), status: 'working', ticketIds: [t2], createdAt: clock(1, 21, 41), said: launchAsk);
    add('nd-demo-3', ref: 'BL-3', number: 3, title: t('Plan the launch week', '排下周的发布计划'), status: 'waiting', ticketIds: [t4], createdAt: clock(1, 21, 41), said: launchAsk);
    add('nd-demo-4', ref: 'BL-4', number: 4, title: t('A yearly option on the plans page', '订阅页加年付选项'), status: 'done', ticketIds: [t6], createdAt: clock(2, 10, 15));
    add('nd-demo-5', ref: 'BL-5', number: 5, title: t('App Store screenshots for 2.0', '2.0 的 App Store 截图'), status: 'todo', createdAt: clock(1, 21, 41), said: launchAsk,
        description: t('Six screenshots, light mode, with the new logging screen first.', '六张截图，浅色模式，新的记录页放第一张。'),
        after: [
          {'id': 'nd-demo-1', 'title': t('Blank screen after signing in on iOS', 'iOS 登录后白屏'), 'status': 'working', 'ref': 'BL-1'},
        ]);
    add('nd-demo-6', title: t('Answer this week\'s customer emails', '回复本周的客户邮件'), status: 'waiting', ticketIds: [t3], createdAt: clock(0, 8, 30));
    add('nd-demo-7', title: t('November revenue and spend', '整理 11 月收入和支出'), status: 'done', ticketIds: [t5], createdAt: clock(1, 19, 30), said: jStr(tickets[t5]!['text']), saidTo: ledger);
    add('nd-demo-8', ref: 'GR-1', number: 1, title: t('What do others charge?', '竞品定价调研'), status: 'done', ticketIds: [t7], createdAt: clock(3, 14, 0));
    needs.last['projectId'] = 'pj-demo-growth';
  }

  /// Last night's words to Atlas that the launch cards came from.
  String get launchAsk => t('Brewlog 2.0 goes out next week. Line up what has to happen before then and hand it to the team.', '豆记 2.0 下周发。帮我把发布前要做的事排一下，交给团队。');

  void _asks() {
    asks.add({
      'id': 'ask-demo-plan',
      'botId': compass,
      'sessionId': 'session-demo-$t4',
      'ticketId': t4,
      'at': clock(0, 9, 5),
      'questions': [
        {
          'id': 'q1',
          'header': t('Launch day', '发布日'),
          'question': t('Which day should Brewlog 2.0 launch?', '豆记 2.0 定在哪天发布？'),
          'options': [
            {'label': t('Tuesday', '下周二'), 'description': t('Monday is left for regression tests', '周一留给回归测试')},
            {'label': t('Thursday', '下周四'), 'description': t('More room for the post and the screenshots', '公告和截图更从容')},
            {'label': t('The Monday after', '再下周一'), 'description': t('A few more days on the login fix', '登录修复多跑几天')},
          ],
        },
      ],
    });
    asks.add({
      'id': 'ask-demo-mail',
      'botId': harbor,
      'sessionId': 'session-demo-$t3',
      'ticketId': t3,
      'at': clock(0, 9, 20),
      'native': true,
      'approval': {
        'tool': 'agently_mail_send',
        'display': {'en': 'Send the replies to 3 customers', 'zh': '给 3 位客户发送回复邮件'},
      },
      'questions': [
        {'id': 'call-demo-1', 'question': 'agently_mail_send: 3 replies'},
      ],
    });
    bots[compass]!['asking'] = 1;
    bots[harbor]!['asking'] = 1;
  }

  // ---- chats

  Map<String, Object?> _msg(
    String chat, {
    required String from,
    required String to,
    required String kind,
    required String text,
    required int at,
    String id = '',
    String ticket = '',
    String status = '',
    String topic = '',
    String via = '',
  }) {
    final m = <String, Object?>{
      'id': id.isEmpty ? newId('msg') : id,
      'from': from,
      'to': to,
      'chat': chat,
      'kind': kind,
      'text': text,
      'at': at,
      if (ticket.isNotEmpty) 'ticket': ticket,
      if (status.isNotEmpty) 'status': status,
      if (topic.isNotEmpty) 'topic': topic,
      if (via.isNotEmpty) 'via': via,
    };
    messages.add(m);
    return m;
  }

  void _messages() {
    // Atlas: last night's request, how it was handed out, a report, this morning's brief, a thread about the price.
    final ask = clock(1, 21, 40);
    _msg(atlas, from: 'user', to: atlas, kind: 'user', at: ask, text: launchAsk);
    _msg(atlas, from: atlas, to: 'user', kind: 'dm', at: ask + 70000, text: zh
        ? '收到。我建了四张卡，放在「豆记 2.0」项目里：\n\n1. **BL-1 iOS 登录后白屏** → Forge\n2. **BL-2 2.0 发布公告** → Echo\n3. **BL-3 排下周的发布计划** → Compass\n4. **BL-5 App Store 截图**：等 BL-1 修好再开始\n\n有进展我在这里告诉你。'
        : 'On it. Four cards, all in the Brewlog 2.0 project:\n\n1. **BL-1 Blank screen after signing in on iOS** → Forge\n2. **BL-2 The 2.0 launch post** → Echo\n3. **BL-3 Plan the launch week** → Compass\n4. **BL-5 App Store screenshots**: starts once BL-1 is fixed\n\nI\'ll tell you here as things move.');
    _msg(atlas, from: atlas, to: forge, kind: 'dm', at: ask + 80000, ticket: t1, text: jStr(tickets[t1]!['text']));
    _msg(atlas, from: atlas, to: echo, kind: 'dm', at: ask + 85000, ticket: t2, text: jStr(tickets[t2]!['text']));
    _msg(atlas, from: atlas, to: compass, kind: 'dm', at: ask + 90000, ticket: t4, text: jStr(tickets[t4]!['text']));
    _msg(atlas, from: ledger, to: 'user', kind: 'reply', at: clock(1, 20, 40), ticket: t5, status: 'done', text: _booksReport());
    _msg(atlas, from: atlas, to: 'user', kind: 'dm', at: clock(0, 9, 0), text: zh
        ? '早上好。昨天以来：\n\n- ✅ 年付选项上线了（Forge）\n- ✅ 11 月的账整理好了（Ledger）\n- 🔧 登录白屏：Forge 找到原因了，正在修\n- ✍️ 发布公告：Echo 在写初稿\n\n**要你决定的**：发布日定哪天（Compass 在「待处理」里问你），还有 Harbor 起草的 3 封客户回复能不能发。'
        : 'Morning. Since yesterday:\n\n- ✅ The yearly plan is live (Forge)\n- ✅ November\'s books are done (Ledger)\n- 🔧 Login blank screen: Forge found the cause and is fixing it\n- ✍️ Launch post: Echo is on the first draft\n\n**For you to decide**: the launch day (Compass asks you in Waiting), and whether Harbor may send the 3 customer replies it drafted.');
    final root = _msg(atlas, from: 'user', to: atlas, kind: 'user', at: clock(1, 18, 20), id: 'msg-demo-price', text: t('Is ¥98 a year the right price?', '年付定 ¥98 合适吗？'));
    _msg(atlas, from: atlas, to: 'user', kind: 'dm', at: clock(1, 18, 21), topic: jStr(root['id']), text: t(
      'It sits where the others are: Echo\'s research found yearly plans at 30–40% off the monthly price, and ¥98 is about 32% off ¥12 a month. I would keep it.',
      '在同类里算正常：Echo 的调研里，年付普遍是月付的 6–7 折，¥98 相当于月付 ¥12 的 6.8 折。我建议就这样。',
    ));
    _msg(atlas, from: 'user', to: atlas, kind: 'user', at: clock(0, 9, 12), topic: jStr(root['id']), text: t('OK, keep it at ¥98.', '好，就定 ¥98。'));
    _msg(atlas, from: atlas, to: 'user', kind: 'dm', at: clock(0, 9, 13), topic: jStr(root['id']), text: t('Done: ¥98 a year it is. It is in the team\'s notes, so everyone quotes the same price.', '好，年付就定 ¥98。已经记进团队笔记，大家报价都会按这个来。'));

    // Each bot's own chat, a little.
    _msg(forge, from: 'user', to: forge, kind: 'user', at: clock(1, 16, 10), text: t('Is the yearly option done?', '年付选项做完了吗？'));
    _msg(forge, from: forge, to: 'user', kind: 'dm', at: clock(1, 16, 31), ticket: t6, text: jStr(jMap(jList(tickets[t6]!['reports']).last)['text']));
    _msg(forge, from: atlas, to: forge, kind: 'dm', at: ask + 80000, ticket: t1, text: jStr(tickets[t1]!['text']));
    _msg(forge, from: forge, to: atlas, kind: 'dm', at: clock(0, 8, 50), ticket: t1, status: 'progress', text: jStr(jMap(jList(tickets[t1]!['reports']).last)['text']));
    _msg(echo, from: atlas, to: echo, kind: 'dm', at: ask + 85000, ticket: t2, text: jStr(tickets[t2]!['text']));
    _msg(compass, from: atlas, to: compass, kind: 'dm', at: ask + 90000, ticket: t4, text: jStr(tickets[t4]!['text']));
    _msg(compass, from: compass, to: 'user', kind: 'reply', at: clock(0, 9, 5), ticket: t4, status: 'question', text: jStr(jMap(jList(tickets[t4]!['reports']).last)['text']));
    _msg(harbor, from: compass, to: harbor, kind: 'dm', at: clock(0, 8, 30), ticket: t3, text: jStr(tickets[t3]!['text']));
    _msg(ledger, from: 'user', to: ledger, kind: 'user', at: clock(1, 19, 30), ticket: t5, text: jStr(tickets[t5]!['text']));
    _msg(ledger, from: ledger, to: 'user', kind: 'reply', at: clock(1, 20, 40), ticket: t5, status: 'done', text: _booksReport());
  }

  /// A thread's summary under its root, as `GET messages` gives it.
  Map<String, Object?>? threadOf(String rootId) {
    final replies = [for (final m in messages) if (m['topic'] == rootId) m];
    if (replies.isEmpty) return null;
    final last = replies.last;
    return {
      'key': 'panel-topic:$rootId',
      'count': replies.length,
      'lastAt': last['at'],
      'last': {'from': last['from'], 'text': _preview(jStr(last['text']))},
      'unread': 0,
      'running': false,
      'answering': false,
      'tickets': <Object?>[],
    };
  }

  // ---- schedules, memory

  /// The next [weekdays] at [hhmm], as a UTC ISO time.
  String _next(List<int> weekdays, String hhmm) {
    final h = int.parse(hhmm.substring(0, 2)), m = int.parse(hhmm.substring(3, 5));
    for (var d = 0; d < 8; d++) {
      final day = DateTime(now.year, now.month, now.day + d, h, m);
      if (weekdays.contains(day.weekday) && day.isAfter(now)) return day.toUtc().toIso8601String();
    }
    return now.toUtc().toIso8601String();
  }

  /// The last time before now on one of [weekdays] at [hhmm].
  int _last(List<int> weekdays, String hhmm) {
    final h = int.parse(hhmm.substring(0, 2)), m = int.parse(hhmm.substring(3, 5));
    for (var d = 0; d < 8; d++) {
      final day = DateTime(now.year, now.month, now.day - d, h, m);
      if (weekdays.contains(day.weekday) && day.isBefore(now)) return day.millisecondsSinceEpoch;
    }
    return 0;
  }

  String get zone => zh ? 'Asia/Shanghai' : 'America/Los_Angeles';

  void _schedules() {
    Map<String, Object?> weekly(String botId, String id, String title, String prompt, List<int> days, String hhmm, {bool paused = false}) => {
          'id': id,
          'title': title,
          'prompt': prompt,
          'kind': 'weekly',
          'scheduledAt': _next(days, hhmm),
          'status': paused ? 'paused' : 'active',
          'timing': {
            'kind': 'weekly',
            'weekly': {'time': '$hhmm:00', 'time_zone': zone, 'weekdays': days},
          },
          'describe': '${days.join(', ')} $hhmm ($zone)',
          // A paused one last ran two weeks before it would have.
          'lastDelivery': {'deliveredAt': _last(days, hhmm) - (paused ? const Duration(days: 14).inMilliseconds : 0)},
          'sessionId': jStr(bots[botId]!['sessionId']),
          'botId': botId,
        };
    schedules[atlas] = [
      weekly(atlas, 'schedule-demo-brief', t('Morning brief', '早间简报'), t('Morning brief: what got done, what is stuck, today\'s top three, and what needs the founder. Eight lines at most.', '早间简报：完成了什么、什么卡住了、今天最重要的三件事、需要创始人决定的事。不超过 8 行。'), [1, 2, 3, 4, 5], '09:00'),
      weekly(atlas, 'schedule-demo-review', t('Weekly review', '周复盘'), t('Weekly review: what got done, what did not and why, and next week\'s priorities.', '周复盘：完成了什么、什么没完成及原因、下周的优先事项。'), [5], '17:30'),
    ];
    schedules[compass] = [
      weekly(compass, 'schedule-demo-inbox', t('Inbox sweep', '收件箱巡检'), t('Inbox sweep: have Harbor go through new customer messages and draft replies.', '收件箱巡检：让 Harbor 过一遍新的客户消息、起草回复。'), [1, 2, 3, 4, 5], '08:30'),
      weekly(compass, 'schedule-demo-numbers', t('Weekly numbers', '每周数据'), t('Weekly numbers: have Ledger update last week\'s revenue, churn and spend, then tell the founder what changed in three lines.', '每周数据：让 Ledger 更新上周的收入、流失和支出，然后用三行告诉创始人有什么变化。'), [1], '09:30'),
      weekly(compass, 'schedule-demo-market', t('Market pulse', '市场脉搏'), t('Market pulse: have Echo check what people say about Brewlog and its rivals this week.', '市场脉搏：让 Echo 看看这周大家怎么聊豆记和同类 App。'), [1], '10:00', paused: true),
    ];
  }

  void _memory() {
    Map<String, Object?> note(String text, String kind, {bool pinned = false, String source = 'user', int days = 5}) =>
        {'id': newId('note'), 'text': text, 'kind': kind, 'pinned': pinned, 'source': source, 'at': ago(days: days), 'updated': ago(days: days)};
    notes['team'] = [
      note(t('The product is Brewlog, a coffee log for iOS and Android, sold by subscription.', '产品叫豆记，记录每天喝的咖啡，iOS 和 Android 都有，订阅制。'), 'fact', pinned: true, days: 12),
      note(t('Replies to customers: friendly, short, signed "Brewlog team".', '回复客户：友好、简短，落款「豆记团队」。'), 'preference', pinned: true, days: 10),
      note(t('Never launch on a Friday.', '发布不安排在周五。'), 'procedure', days: 6),
      note(t('Prices: ¥12 a month, ¥98 a year (since BL-4).', '价格：月付 ¥12，年付 ¥98（BL-4 起）。'), 'fact', source: 'bot', days: 1),
    ];
    notes[project] = [
      note(t('Release builds go through TestFlight for a day first.', '正式版先在 TestFlight 上放一天。'), 'procedure', days: 4),
      note(t('Sign in with Apple is the most used sign-in (about 70%).', '用 Apple 登录的人最多（约 70%）。'), 'fact', source: 'bot', days: 2),
    ];
    notes[forge] = [
      note(t('The app is Flutter; the server is a small Node service on Fly.io.', 'App 用 Flutter 写，服务端是部署在 Fly.io 上的一个 Node 小服务。'), 'fact', source: 'bot', days: 9),
      note(t('Run the UI tests before saying something is done.', '说做完之前先跑 UI 测试。'), 'lesson', source: 'bot', days: 3),
    ];
    journal[forge] = [
      {'id': t6, 'at': clock(1, 16, 30), 'title': jStr(tickets[t6]!['title']), 'summary': t('Yearly plan added, Stripe price made, tests pass.', '加了年付，建好 Stripe 价格，测试全过。')},
    ];
    journal[ledger] = [
      {'id': t5, 'at': clock(1, 20, 40), 'title': jStr(tickets[t5]!['title']), 'summary': t('November net up 12%; one refund flagged.', '11 月净收入涨 12%；标出一笔可疑退款。')},
    ];
    journal[echo] = [
      {'id': t7, 'at': clock(3, 17, 20), 'title': jStr(tickets[t7]!['title']), 'summary': t('Five rivals compared; yearly plans 30–40% off.', '对比了五个竞品；年付普遍 6–7 折。')},
    ];
  }

  String _day(int daysAgo) {
    final d = DateTime(now.year, now.month, now.day - daysAgo);
    return '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  }

  Map<String, Object?> memoryOf(String scope) {
    final base = <String, Object?>{
      'scope': scope,
      'notes': notes[scope] ?? const <Object?>[],
      'today': _day(0),
      'settings': jMap(settings['memory']),
      'dream': {'lastDate': _day(0), 'lastAt': clock(0, 3, 0)},
    };
    if (scope == 'team') {
      return {
        ...base,
        'projects': [
          {'id': project, 'key': 'BL', 'name': t('Brewlog 2.0', '豆记 2.0'), 'count': notes[project]?.length ?? 0},
        ],
        'digests': [
          {
            'date': _day(1),
            'text': t(
              'The yearly plan went live and November\'s books closed 12% up. The login blank screen on iOS is the one thing between us and launch; Forge has the cause. The launch day waits for the founder.',
              '年付上线，11 月净收入涨 12%。iOS 登录白屏是发布前唯一的拦路虎，Forge 已找到原因。发布日等创始人拍板。',
            ),
          },
        ],
      };
    }
    if (scope == project) return {...base, 'project': {'id': project, 'key': 'BL', 'name': t('Brewlog 2.0', '豆记 2.0')}};
    return {...base, 'journal': journal[scope] ?? const <Object?>[]};
  }

  // ---- usage

  /// `GET usage?range=`: made-up calls over the days of the range, by bot, model and kind.
  Map<String, Object?> usage(String range) {
    final days = switch (range) {
      'today' => 1,
      '30d' => 30,
      '90d' => 90,
      'all' => 120,
      _ => 7,
    };
    const day = 86400000;
    final start = DateTime(now.year, now.month, now.day - (days - 1)).millisecondsSinceEpoch;
    // Tokens a bot used on a day: more on weekdays, more lately, steady per bot.
    const weight = {atlas: 1.0, compass: 0.6, forge: 2.6, echo: 0.9, harbor: 0.4, ledger: 0.3};
    final series = <Map<String, Object?>>[];
    final byBot = <String, int>{for (final b in order) b: 0};
    for (var i = 0; i < days; i++) {
      final t = DateTime(now.year, now.month, now.day - (days - 1 - i));
      final weekday = t.weekday <= 5 ? 1.0 : 0.35;
      final age = (days - 1 - i);
      final ramp = age > 20 ? 0.5 : 1.0;
      final m = <String, int>{};
      for (final b in order) {
        final wobble = 0.75 + ((t.day * 7 + order.indexOf(b) * 13) % 10) / 20;
        final v = (120000 * weight[b]! * weekday * ramp * wobble).round();
        if (v > 0) m[b] = v;
        byBot[b] = byBot[b]! + v;
      }
      series.add({'t': t.millisecondsSinceEpoch, 'tokens': m.values.fold<int>(0, (a, b) => a + b), 'byBot': m, 'cost': <String, Object?>{}});
    }
    final total = byBot.values.fold<int>(0, (a, b) => a + b);
    Map<String, Object?> totals(int tokens, {int tasks = 0}) {
      final input = (tokens * 0.27).round(), cache = (tokens * 0.69).round(), output = tokens - input - cache;
      return {
        'tokens': tokens,
        'input': input,
        'output': output,
        'cacheRead': cache,
        'cacheWrite': 0,
        'calls': (tokens / 9000).round(),
        'cost': {'USD': double.parse((tokens / 1000000 * 0.26).toStringAsFixed(3))},
        'unpriced': 0,
        'tasks': tasks,
      };
    }

    final taskRows = [
      for (final id in [t1, t6, t7, t2, t5, t4, t3])
        if (jMs(tickets[id]!['createdAt']) >= start || range == 'all')
          {
            'id': 'run-$id',
            'bot': tickets[id]!['botId'],
            'trigger': 'ticket',
            'ticket': id,
            'title': tickets[id]!['title'],
            'start': jMs(tickets[id]!['startedAt']),
            'end': jMs(jMap(jList(tickets[id]!['runs']).first)['end']),
            'status': jStr(jMap(jList(tickets[id]!['runs']).first)['status']),
            'tokens': jInt(jMap(tickets[id]!['usage'])['tokens']),
            'calls': jInt(jMap(tickets[id]!['usage'])['calls']),
            'cost': jMap(tickets[id]!['usage'])['cost'],
          },
    ];
    final models = jList(catalog['models']).map(jMap).toList();
    String modelId(int i) => models.length > i ? jStr(models[i]['model']) : 'deepseek-v4';
    String provider(int i) => models.length > i ? jStr(models[i]['provider']) : 'deepseek';
    return {
      'range': {'name': range, 'from': start, 'to': start + days * day, 'bucket': day},
      // Tasks and the two schedules that run on weekdays.
      'totals': {...totals(total, tasks: taskRows.length + 2 * (days * 5 / 7).ceil()), 'cacheRate': 0.69},
      'prev': totals((total * 0.82).round()),
      'series': series,
      'bots': [
        for (final b in [...order]..sort((a, c) => byBot[c]!.compareTo(byBot[a]!)))
          {'bot': b, ...totals(byBot[b]!, tasks: taskRows.where((r) => r['bot'] == b).length + (b == atlas || b == compass ? (days * 5 / 7).ceil() : 0))},
      ],
      'models': [
        {...totals((total * 0.78).round()), 'provider': provider(0), 'model': modelId(0), 'priced': true, 'priceSource': null},
        {...totals(total - (total * 0.78).round()), 'provider': provider(1), 'model': modelId(1), 'priced': true, 'priceSource': null},
      ],
      'kinds': [
        {'kind': 'chat', ...totals((total * 0.86).round())},
        {'kind': 'memory', ...totals((total * 0.08).round())},
        {'kind': 'dream', ...totals((total * 0.04).round())},
        {'kind': 'compaction', ...totals(total - (total * 0.86).round() - (total * 0.08).round() - (total * 0.04).round())},
      ],
      'schedules': [
        {'id': 'schedule-demo-brief', 'title': t('Morning brief', '早间简报'), 'bot': atlas, 'runs': (days * 5 / 7).ceil(), 'tokens': (days * 5 / 7).ceil() * 21000, 'cost': {'USD': double.parse(((days * 5 / 7).ceil() * 0.005).toStringAsFixed(3))}},
        {'id': 'schedule-demo-inbox', 'title': t('Inbox sweep', '收件箱巡检'), 'bot': compass, 'runs': (days * 5 / 7).ceil(), 'tokens': (days * 5 / 7).ceil() * 34000, 'cost': {'USD': double.parse(((days * 5 / 7).ceil() * 0.008).toStringAsFixed(3))}},
      ],
      'tasks': taskRows,
      'topTasks': [...taskRows]..sort((a, b) => jInt(b['tokens']).compareTo(jInt(a['tokens']))),
      'tickets': [
        for (final r in taskRows) {'id': r['ticket'], 'bot': r['bot'], 'title': r['title'], 'runs': 1, ...totals(jInt(r['tokens']))},
      ],
      'priceList': <Object?>[],
    };
  }
}
