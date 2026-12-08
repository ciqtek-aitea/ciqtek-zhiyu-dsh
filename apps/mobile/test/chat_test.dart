import 'dart:typed_data';

import 'package:dsh_bots/core/chat_logic.dart';
import 'package:dsh_bots/core/models.dart';
import 'package:dsh_bots/core/tasks.dart';
import 'package:dsh_bots/core/timeline.dart';
import 'package:dsh_bots/ui/composer.dart';
import 'package:flutter_test/flutter_test.dart';

const t0 = 1764900000000; // a fixed moment, in ms
const min = 60 * 1000;

Map<String, Object?> msg(String id, {String from = 'user', String to = 'b1', String text = '', int at = t0, String kind = 'user', String? topic, String? replyTo, String? movedTo, Object? ticket, Object? report, bool hidden = false}) => {
      'id': id,
      'from': from,
      'to': to,
      'text': text.isEmpty ? id : text,
      'at': at,
      'kind': kind,
      'topic': ?topic,
      'replyTo': ?replyTo,
      'movedTo': ?movedTo,
      'ticket': ?ticket,
      'report': ?report,
      if (hidden) 'hidden': true,
    };

List<Message> parseAll(List<Map<String, Object?>> raw) => MessagesPage.parse({'items': raw})!.items;

void main() {
  group('messages', () {
    test('a page drops hidden rows; threads are keyed by root, and a 0.9 Host calls them topics', () {
      final page = MessagesPage.parse({
        'items': [msg('m1'), msg('m2', hidden: true), {'id': 7, 'from': 'b1', 'to': 'user', 'text': 'n', 'at': DateTime.fromMillisecondsSinceEpoch(t0).toUtc().toIso8601String(), 'kind': 'dm'}, {'no': 'id'}],
        'threads': {
          'm1': {'count': 2, 'lastAt': t0 + min, 'unread': 1, 'answering': true, 'last': {'from': 'b1', 'text': 'ok'}, 'tickets': [{'id': 'tk1', 'stage': 'working'}]},
          'bad': 'x',
        },
      })!;
      expect(page.items.map((m) => m.id), ['m1', '7']);
      expect(page.items[1].at, t0, reason: 'a number id and an ISO time read too');
      expect(page.threads.keys, ['m1']);
      final t = page.threads['m1']!;
      expect((t.count, t.unread, t.answering, t.lastFrom, t.tickets.single.id), (2, 1, true, 'b1', 'tk1'));
      expect(MessagesPage.parse({'items': [], 'topics': {'r': {'count': 1}}})!.threads.keys, ['r']);
      expect(MessagesPage.parse({'oops': 1}), isNull);
    });

    test('a message carries its report, ticket, images, files, handed-over files and quote', () {
      final m = Message.parse({
        'id': 'r1',
        'from': 'b2',
        'to': 'b1',
        'kind': 'report',
        'at': t0,
        'text': 'done',
        'report': {'status': 'done'},
        'ticket': {'id': 'tk9'},
        'images': [{'id': 'i1', 'url': '/__dsh_bots/image/i1', 'width': 400, 'height': 300}, {'id': 'x', 'url': 'https://evil/x.png'}],
        'files': [{'path': '/a/b.txt', 'name': 'b.txt'}],
        'delivered': [{'path': '/out/r.pdf', 'name': 'r.pdf', 'sessionId': 's/1', 'seq': 4, 'index': 0}],
        'quote': {'id': 'q', 'from': 'user', 'text': 'please'},
      })!;
      expect(m.status, 'done');
      expect(m.ticket, 'tk9');
      expect(m.images.map((i) => i.id), ['i1'], reason: 'only images the plugin serves');
      expect(m.files.single.name, 'b.txt');
      expect(m.delivered.single.route, 'delivered/s%2F1/4/0');
      expect(m.quote?.text, 'please');
    });
  });

  group('threads', () {
    test('replies go under their root, in order; bot traffic about it does not count', () {
      final items = parseAll([
        msg('r', text: 'root'),
        msg('a', from: 'b1', to: 'user', kind: 'dm', topic: 'r', at: t0 + 2 * min),
        msg('x', from: 'b1', to: 'b2', kind: 'dm', topic: 'r', at: t0 + 3 * min),
        msg('u', topic: 'r', replyTo: 'r', at: t0 + 1 * min),
        msg('m', from: 'b1', to: 'user', kind: 'dm', movedTo: 'r', at: t0 + 4 * min),
      ]);
      final index = threadIndex(items, const {});
      expect(index.roots['r']!.replies.map((m) => m.id), ['u', 'a', 'm']);
      expect(threadOf(items.last), 'r', reason: 'moved into the thread');
      expect(inThread(items.last, 'r'), isTrue);
      expect(inThread(items.first, 'r'), isFalse, reason: 'the root is not its own reply');
    });

    test('a thread whose replies sit right under it reads as the chat: no bar; one interleaved gets a bar', () {
      final together = parseAll([
        msg('r'),
        msg('a', from: 'b1', to: 'user', kind: 'dm', topic: 'r', at: t0 + min),
        msg('x', from: 'b1', to: 'b2', kind: 'dm', at: t0 + 2 * min),
        msg('b', topic: 'r', at: t0 + 3 * min),
      ]);
      expect(threadBarShows(threadIndex(together, {'r': const ThreadSummary(count: 2)}), 'r'), isFalse);
      final apart = parseAll([
        msg('r'),
        msg('other', at: t0 + min),
        msg('a', from: 'b1', to: 'user', kind: 'dm', topic: 'r', at: t0 + 2 * min),
      ]);
      final index = threadIndex(apart, {'r': const ThreadSummary(count: 1)});
      expect(threadBarShows(index, 'r'), isTrue);
      final rows = chatRows(apart, fold: index);
      expect(rows.whereType<ThreadBarRow>().single.m.id, 'r');
      // A thread that is answering shows its bar even with nothing in it yet.
      expect(threadBarShows(threadIndex(parseAll([msg('s')]), {'s': const ThreadSummary(answering: true, running: true)}), 's'), isTrue);
    });

    test('a bot reply quotes the person\'s latest message of the thread; one right under its thread quotes nothing', () {
      final items = parseAll([
        msg('r', text: 'root'),
        msg('other', at: t0 + min),
        msg('u1', text: 'first ask', topic: 'r', at: t0 + 2 * min),
        msg('b1r', from: 'b1', to: 'user', kind: 'dm', topic: 'r', at: t0 + 3 * min),
      ]);
      final index = threadIndex(items, const {});
      final bot = items.last;
      expect(quoteFor(bot, index)?.id, 'u1');
      expect(chatQuote(bot, items[2], index), isNull, reason: 'the message above is of the same thread');
      expect(chatQuote(items[2], items[1], index)?.id, 'r', reason: 'the person picked the thread: it always shows');
      expect(chatQuote(items[1], items[0], index), isNull, reason: 'a message of the chat itself');
    });

    test('in a thread the root goes without saying; a reply to another of its messages quotes it', () {
      final items = parseAll([
        msg('r'),
        msg('a', from: 'b1', to: 'user', kind: 'dm', topic: 'r', at: t0 + min, text: 'answer'),
        msg('u', topic: 'r', replyTo: 'a', at: t0 + 2 * min),
        msg('v', topic: 'r', replyTo: 'r', at: t0 + 3 * min),
      ]);
      expect(threadQuote(items[2], 'r', items)?.text, 'answer');
      expect(threadQuote(items[3], 'r', items), isNull);
    });
  });

  group('rows', () {
    test('a day divider, then grouping within five minutes of the same sender', () {
      final items = parseAll([
        msg('a', from: 'b1', to: 'user', kind: 'dm'),
        msg('b', from: 'b1', to: 'user', kind: 'dm', at: t0 + 4 * min),
        msg('c', from: 'b1', to: 'user', kind: 'dm', at: t0 + 10 * min),
        msg('d', at: t0 + 11 * min),
      ]);
      final rows = chatRows(items);
      expect(rows.first, isA<DayRow>());
      final m = rows.whereType<MessageRow>().toList();
      expect(m.map((r) => r.grouped), [false, true, false, false]);
    });

    test('consecutive bot traffic is one group; a later message of a task already opened adds to it; self-talk is not shown', () {
      final items = parseAll([
        msg('open', from: 'b1', to: 'b2', kind: 'dm', ticket: 'tk', text: 'please do X'),
        msg('more', from: 'b1', to: 'b2', kind: 'dm', ticket: 'tk', at: t0 + min, text: 'also Y'),
        msg('self', from: 'b1', to: 'b1', kind: 'dm', ticket: 'tk2', at: t0 + 2 * min),
        msg('done', from: 'b2', to: 'b1', kind: 'report', ticket: 'tk', report: 'done', at: t0 + 3 * min),
      ]);
      final rows = chatRows(items);
      final traffic = rows.whereType<TrafficRow>().single;
      expect(traffic.items.map((x) => (x.$1.id, x.$2)), [('open', false), ('more', true), ('done', false)]);
      expect(addedToTasks(items), {'more'});
    });

    test('a topic row breaks the chat', () {
      final rows = chatRows(parseAll([msg('a'), {'id': 'tp', 'kind': 'topic', 'at': t0 + min, 'text': '', 'reason': 'manual'}, msg('b', at: t0 + 2 * min)]));
      expect(rows.map((r) => r.runtimeType), [DayRow, MessageRow, TopicRow, MessageRow]);
      expect((rows.last as MessageRow).grouped, isFalse);
    });

    test('rows sent from here stay until the Host lists them', () {
      final listed = parseAll([msg('a')]);
      final local = [Message.parse(msg('local-1'))!.copyWith(local: true, pending: true), Message.parse(msg('a'))!.copyWith(local: true)];
      expect(mergeLocal(listed, local).map((m) => m.id), ['a', 'local-1']);
    });
  });

  group('asks', () {
    final question = Ask.parse({
      'id': 'ask-1',
      'botId': 'b2',
      'sessionId': 's',
      'ticketId': 'tk',
      'questions': [
        {'id': 'q1', 'question': 'Which branch?', 'options': [{'label': 'main', 'description': 'the default'}, {'label': 'dev'}]},
      ],
    })!;
    final several = Ask.parse({
      'id': 'ask-2',
      'questions': [
        {'id': 'q1', 'question': 'Targets?', 'multiSelect': true, 'options': [{'label': 'ios'}, {'label': 'android'}]},
        {'id': 'q2', 'question': 'Name?'},
      ],
    })!;
    final approval = Ask.parse({
      'id': 'ask-3',
      'native': true,
      'approval': {'tool': 'bash', 'display': {'en': 'Run ls', 'zh': '运行 ls'}},
      'questions': [{'id': 'call-1', 'question': 'bash: ls'}],
    })!;
    final native = Ask.parse({'id': 'ask-4', 'native': true, 'questions': [{'id': 'n1', 'question': 'Pick one'}]})!;

    test('kinds: a quick question, several, an approval, a question only the conversation can answer', () {
      expect((question.quick, question.isApproval, question.answerable), (true, false, true));
      expect(question.questions.single.options.first.description, 'the default');
      expect(several.quick, isFalse);
      expect((approval.isApproval, approval.answerable, approval.approvalText('zh', approval.questions.single)), (true, false, '运行 ls'));
      expect(approval.approvalText('fr', approval.questions.single), 'Run ls');
      expect((native.isApproval, native.answerable), (false, false));
      expect(Ask.parse({'id': 'x'}), isNull);
    });

    test('answers: one item per question, own words when typed; nothing while one is unanswered', () {
      final q1 = several.questions[0];
      final q2 = several.questions[1];
      var picks = <String, AskPick>{'q1': const AskPick().choose(q1, 'ios').choose(q1, 'android').choose(q1, 'ios')};
      expect(askAnswerBody(several, picks), isNull);
      picks = {...picks, 'q2': const AskPick().typed(q2, '  Atlas  ')};
      expect(askAnswerBody(several, picks), {
        'answers': [
          {'id': 'q1', 'selected': ['android']},
          {'id': 'q2', 'selected': <String>[], 'custom': 'Atlas'},
        ],
      });
      // A single choice: own words replace the option, an option replaces own words.
      final single = question.questions.single;
      expect(const AskPick().choose(single, 'main').typed(single, 'feature').selected, isEmpty);
      expect(const AskPick().typed(single, 'feature').choose(single, 'dev').custom, '');
    });

    test('an approval is allowed once or rejected', () {
      expect(approvalBody(allow: true), {'outcome': 'allowed-once'});
      expect(approvalBody(allow: false), {'outcome': 'rejected'});
    });

    test('state: what waits counts an ask on a task once, with its task', () {
      final s = BotsState.parse({
        'bots': [{'id': 'b2', 'name': 'Forge', 'handle': 'forge', 'sessionId': 's'}],
        'asks': [
          {'id': 'a1', 'botId': 'b2', 'sessionId': 's', 'ticketId': 'tk', 'questions': [{'id': 'q', 'question': '?'}]},
          {'id': 'a2', 'botId': 'b2', 'sessionId': 's', 'questions': [{'id': 'q', 'question': '?'}]},
        ],
        'attention': [{'id': 'tk', 'botId': 'b2', 'stage': 'question', 'asking': true}],
      });
      expect((s.asks, s.attention, s.waiting), (2, 1, 2));
      expect(s.asksIn('s').map((a) => a.id), ['a1', 'a2']);
    });
  });

  group('tasks', () {
    test('a task view: reports oldest first with their files; ended, archived, who asked', () {
      final v = TicketView.parse({
        'id': 'tk',
        'title': 'Fix CI',
        'botId': 'b2',
        'stage': 'done',
        'requester': {'kind': 'bot', 'botId': 'b1'},
        'createdAt': t0,
        'text': 'Make CI green',
        'reports': [
          {'at': t0 + 2 * min, 'status': 'done', 'text': 'green', 'files': [{'path': '/o/log.txt', 'name': 'log.txt', 'sessionId': 's', 'seq': 2, 'index': 0}]},
          {'at': t0 + min, 'status': 'progress', 'text': 'half'},
        ],
        'ended': {'at': t0 + 3 * min},
        'archivedAt': t0 + 4 * min,
        'sessionId': 's',
      })!;
      expect(v.reports.map((r) => r.status), ['progress', 'done']);
      expect(v.reports.last.files.single.route, 'delivered/s/2/0');
      expect((v.open, v.archived, v.row.requesterBot, v.row.canRetry), (false, true, 'b1', false));
      final failed = TicketRow.parse({'id': 'f', 'stage': 'failed', 'requester': {'kind': 'user'}})!;
      expect((failed.canRetry, failed.open, failed.requesterBot), (true, true, ''), reason: 'a failed task can still be retried, stopped or closed');
    });
  });

  group('composer', () {
    test('an image is known by its first bytes, as the Host checks it', () {
      expect(imageTypeOf(Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0])), 'image/png');
      expect(imageTypeOf(Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0])), 'image/jpeg');
      expect(imageTypeOf(Uint8List.fromList('GIF89a'.codeUnits)), 'image/gif');
      expect(imageTypeOf(Uint8List.fromList([...'RIFF'.codeUnits, 0, 0, 0, 0, ...'WEBP'.codeUnits])), 'image/webp');
      expect(imageTypeOf(Uint8List.fromList([...'RIFF'.codeUnits, 0, 0, 0, 0, ...'WAVE'.codeUnits])), isNull);
      expect(imageTypeOf(Uint8List.fromList([0, 0, 0, 0x18, ...'ftypheic'.codeUnits])), isNull, reason: 'HEIC is re-encoded by the picker first');
      expect(imageUploadBody(Uint8List.fromList([1, 2, 3]), 'image/png', 'a.png'), {'mediaType': 'image/png', 'data': 'AQID', 'name': 'a.png'});
    });
  });
}
