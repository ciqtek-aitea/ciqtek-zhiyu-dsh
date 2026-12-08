// The pieces of a chat, as the panel draws them (client.js: MessageRow, BotTraffic, TrafficItem, ThreadBar,
// QuoteLine, Clamp, WorkingRow, DeliveredCard, MessageImages, MessageFiles, StageChip, ReportChip, TaskChip).

import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/chat_logic.dart';
import '../core/clock.dart';
import '../core/display.dart';
import '../core/models.dart';
import '../core/tasks.dart';
import '../core/timeline.dart';
import '../l10n/app_localizations.dart';
import '../state/chat_state.dart';
import '../state/providers.dart';
import 'avatar.dart';
import 'image_viewer.dart';
import 'task_page.dart';

// --- words and times -----------------------------------------------------------------------

String langOf(BuildContext context) => Localizations.localeOf(context).languageCode == 'zh' ? 'zh' : 'en';

String _locale(BuildContext context) => Localizations.localeOf(context).languageCode;

/// A time of day, `14:05`.
String fmtClock(BuildContext context, int ms) => ms <= 0 ? '' : DateFormat.Hm(_locale(context)).format(DateTime.fromMillisecondsSinceEpoch(ms));

/// A day as a chat's divider says it: today, else its weekday and date.
String fmtDay(BuildContext context, int ms) {
  final d = DateTime.fromMillisecondsSinceEpoch(ms);
  final now = appNow();
  if (d.year == now.year && d.month == now.month && d.day == now.day) return AppLocalizations.of(context).today;
  return DateFormat.MMMEd(_locale(context)).format(d);
}

/// How long ago, as the panel's `fmtAgo`.
String fmtAgo(BuildContext context, int at, [int? now]) {
  if (at <= 0) return '';
  final l = AppLocalizations.of(context);
  final a = ((now ?? appNow().millisecondsSinceEpoch) - at).abs();
  if (a < 45000) return l.justNow;
  if ((a / 60000).round() < 60) return l.agoMin((a / 60000).round());
  if ((a / 3600000).round() < 24) return l.agoHour((a / 3600000).round());
  if ((a / 86400000).round() < 30) return l.agoDay((a / 86400000).round());
  return DateFormat.yMMMd(_locale(context)).format(DateTime.fromMillisecondsSinceEpoch(at));
}

/// A running time as a timer reads: 42s, 1m 05s, 1h 02m.
String fmtElapsed(AppLocalizations l, int ms) {
  final sec = ms < 0 ? 0 : ms ~/ 1000;
  String pad(int n) => n.toString().padLeft(2, '0');
  if (sec < 60) return l.elapsedS(sec);
  if (sec < 3600) return l.elapsedM(sec ~/ 60, pad(sec % 60));
  return l.elapsedH(sec ~/ 3600, pad((sec ~/ 60) % 60));
}

String channelName(AppLocalizations l, String kind) => switch (kind) {
      'telegram' => 'Telegram',
      'discord' => 'Discord',
      'slack' => 'Slack',
      'feishu' => l.feishu,
      'github' => 'GitHub',
      'schedule' => l.scheduler,
      'board' => l.tabBoard,
      _ => kind,
    };

String stageLabel(AppLocalizations l, String stage) => switch (stage) {
      'question' => l.stageQuestion,
      'failed' => l.stageFailed,
      'stalled' => l.stageStalled,
      'queued' => l.stageQueued,
      'working' => l.stageWorking,
      'done' => l.stageDone,
      'stopped' => l.stageStopped,
      _ => stage,
    };

String reportLabel(AppLocalizations l, String status) => switch (status) {
      'progress' => l.reportProgress,
      'done' => l.reportDone,
      'blocked' => l.reportBlocked,
      'question' => l.reportQuestion,
      _ => status,
    };

String taskTitle(AppLocalizations l, String title) => title.trim().isEmpty ? l.untitledTask : title.trim();

Color warnColor(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? const Color(0xFFF5A524) : const Color(0xFFC77700);
Color okColor(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? const Color(0xFF4ADE80) : const Color(0xFF16A34A);

Color stageColor(BuildContext context, String stage) {
  final cs = Theme.of(context).colorScheme;
  return switch (stage) {
    'question' || 'stalled' => warnColor(context),
    'failed' => cs.error,
    'working' => okColor(context),
    'done' => cs.primary,
    _ => cs.outline,
  };
}

Color reportColor(BuildContext context, String status) => switch (status) {
      'done' => okColor(context),
      'blocked' => Theme.of(context).colorScheme.error,
      'question' => warnColor(context),
      _ => Theme.of(context).colorScheme.outline,
    };

// --- who said it --------------------------------------------------------------------------

enum PartyKind { bot, user, schedule, system, unknown }

/// Who a message end is: a bot, the person, the scheduler, or Bots itself.
class Party {
  const Party(this.kind, this.name, [this.bot]);

  final PartyKind kind;
  final String name;
  final Bot? bot;
}

Party partyOf(AppLocalizations l, BotsState? s, String id) {
  if (id == 'user') return Party(PartyKind.user, l.you);
  if (id == 'schedule') return Party(PartyKind.schedule, l.scheduler);
  if (id == 'system') return const Party(PartyKind.system, 'Bots');
  final b = s?.bot(id);
  return b != null ? Party(PartyKind.bot, b.displayName, b) : Party(PartyKind.unknown, id.isEmpty ? '?' : id);
}

class PartyAvatar extends ConsumerWidget {
  const PartyAvatar({super.key, required this.party, this.size = 28});

  final Party party;
  final double size;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (party.bot != null) return BotAvatarView(bot: party.bot!, api: ref.watch(currentLinkProvider)?.api, size: size);
    final cs = Theme.of(context).colorScheme;
    final icon = switch (party.kind) {
      PartyKind.user => Icons.person,
      PartyKind.schedule => Icons.schedule,
      _ => Icons.auto_awesome,
    };
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(color: cs.surfaceContainerHighest, shape: BoxShape.circle),
      child: Icon(icon, size: size * 0.55, color: cs.onSurfaceVariant),
    );
  }
}

// --- small labels -----------------------------------------------------------------------

/// A small coloured label.
class Tag extends StatelessWidget {
  const Tag(this.label, {super.key, required this.color, this.icon, this.dot = false});

  final String label;
  final Color color;
  final IconData? icon;
  final bool dot;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(99)),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (dot) ...[Container(width: 6, height: 6, decoration: BoxDecoration(color: color, shape: BoxShape.circle)), const SizedBox(width: 4)],
          if (icon != null) ...[Icon(icon, size: 11, color: color), const SizedBox(width: 3)],
          Flexible(
            child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: color, height: 1.3)),
          ),
        ],
      ),
    );
  }
}

class StageChip extends StatelessWidget {
  const StageChip(this.stage, {super.key});

  final String stage;

  @override
  Widget build(BuildContext context) {
    if (stage.isEmpty) return const SizedBox.shrink();
    return Tag(stageLabel(AppLocalizations.of(context), stage), color: stageColor(context, stage), dot: stage == 'working');
  }
}

class ReportChip extends StatelessWidget {
  const ReportChip(this.status, {super.key});

  final String status;

  @override
  Widget build(BuildContext context) =>
      status.isEmpty ? const SizedBox.shrink() : Tag(reportLabel(AppLocalizations.of(context), status), color: reportColor(context, status));
}

/// A task's stage, or that it waits for the person's answer (or approval).
class TaskChip extends StatelessWidget {
  const TaskChip(this.row, {super.key});

  final TicketRow row;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    if (row.asking) return Tag(row.askingApproval ? l.approvalChip : l.askingChip, color: warnColor(context), icon: Icons.help_outline);
    return StageChip(row.stage);
  }
}

// --- text --------------------------------------------------------------------------------

Future<void> openLink(String? href) async {
  final uri = Uri.tryParse(href ?? '');
  if (uri == null || !(uri.isScheme('http') || uri.isScheme('https') || uri.isScheme('mailto'))) return;
  await launchUrl(uri, mode: LaunchMode.externalApplication);
}

/// A bot's words as Markdown: headings, lists, quotes, tables, links, and code blocks that scroll sideways.
class MarkdownText extends StatelessWidget {
  const MarkdownText(this.text, {super.key, this.style});

  final String text;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final cs = theme.colorScheme;
    final base = (style ?? theme.textTheme.bodyMedium!).copyWith(height: 1.45, color: style?.color ?? cs.onSurface);
    final size = base.fontSize ?? 14;
    final mono = base.copyWith(
      fontFamily: theme.platform == TargetPlatform.iOS ? 'Menlo' : 'monospace',
      fontSize: size * 0.88,
      backgroundColor: cs.surfaceContainerHighest,
    );
    final sheet = MarkdownStyleSheet(
      p: base,
      a: base.copyWith(color: cs.primary, decoration: TextDecoration.underline, decorationColor: cs.primary.withValues(alpha: 0.5)),
      code: mono,
      h1: base.copyWith(fontSize: size * 1.3, fontWeight: FontWeight.w700),
      h2: base.copyWith(fontSize: size * 1.2, fontWeight: FontWeight.w700),
      h3: base.copyWith(fontSize: size * 1.1, fontWeight: FontWeight.w700),
      h4: base.copyWith(fontWeight: FontWeight.w700),
      h5: base.copyWith(fontWeight: FontWeight.w600),
      h6: base.copyWith(fontWeight: FontWeight.w600, color: cs.onSurfaceVariant),
      em: base.copyWith(fontStyle: FontStyle.italic),
      strong: base.copyWith(fontWeight: FontWeight.w700),
      del: base.copyWith(decoration: TextDecoration.lineThrough),
      blockquote: base.copyWith(color: cs.onSurfaceVariant),
      blockquotePadding: const EdgeInsets.only(left: 10, top: 2, bottom: 2),
      blockquoteDecoration: BoxDecoration(border: Border(left: BorderSide(color: cs.outlineVariant, width: 3))),
      codeblockPadding: const EdgeInsets.all(10),
      codeblockDecoration: BoxDecoration(color: cs.surfaceContainerHighest, borderRadius: BorderRadius.circular(8)),
      img: base,
      checkbox: base.copyWith(color: cs.primary),
      blockSpacing: 8,
      listIndent: 22,
      listBullet: base,
      tableHead: base.copyWith(fontWeight: FontWeight.w600),
      tableBody: base,
      tableBorder: TableBorder.all(color: cs.outlineVariant, width: 0.6),
      tableColumnWidth: const IntrinsicColumnWidth(),
      tableCellsPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      horizontalRuleDecoration: BoxDecoration(border: Border(top: BorderSide(color: cs.outlineVariant))),
    );
    return MarkdownBody(
      data: text,
      styleSheet: sheet,
      softLineBreak: true,
      extensionSet: md.ExtensionSet.gitHubFlavored,
      onTapLink: (_, href, _) => unawaited(openLink(href)),
      // Pictures a reply links to are not fetched (their address is anyone's): the link is shown instead.
      imageBuilder: (uri, title, alt) => GestureDetector(
        onTap: () => unawaited(openLink(uri.toString())),
        child: Text('🖼 ${(alt ?? '').isNotEmpty ? alt : uri.host}', style: sheet.a),
      ),
    );
  }
}

/// Long text folded to about [lines] lines, with a toggle (the panel's `Clamp`).
class Folded extends StatefulWidget {
  const Folded({super.key, required this.text, required this.lines, required this.child, this.toggleColor});

  final String text;
  final int lines;
  final Widget child;
  final Color? toggleColor;

  static bool isLong(String text, int lines) => text.length > lines * 90 || '\n'.allMatches(text).length + 1 > lines;

  @override
  State<Folded> createState() => _FoldedState();
}

class _FoldedState extends State<Folded> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    if (!Folded.isLong(widget.text, widget.lines)) return widget.child;
    final folded = !_open;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (folded)
          ShaderMask(
            shaderCallback: (r) => const LinearGradient(begin: Alignment.topCenter, end: Alignment.bottomCenter, colors: [Colors.white, Colors.white, Colors.transparent], stops: [0, 0.7, 1]).createShader(r),
            blendMode: BlendMode.dstIn,
            child: ClipRect(child: ConstrainedBox(constraints: BoxConstraints(maxHeight: widget.lines * 21.0), child: widget.child)),
          )
        else
          widget.child,
        GestureDetector(
          onTap: () => setState(() => _open = !_open),
          child: Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(_open ? l.showLess : l.showMore, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: widget.toggleColor ?? Theme.of(context).colorScheme.primary)),
          ),
        ),
      ],
    );
  }
}

/// The message a reply quotes, on top of it: who and a line or two. A tap opens its thread.
class QuoteLine extends ConsumerWidget {
  const QuoteLine({super.key, required this.quote, this.light = false, this.onTap});

  final Quote quote;
  final bool light;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final s = ref.watch(botsProvider.select((v) => v.state));
    final who = quote.from == 'user' && quote.who.isNotEmpty ? quote.who : partyOf(l, s, quote.from).name;
    final color = light ? cs.onPrimary : cs.onSurfaceVariant;
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.fromLTRB(8, 3, 8, 3),
        decoration: BoxDecoration(
          color: light ? cs.onPrimary.withValues(alpha: 0.12) : cs.surfaceContainerHighest.withValues(alpha: 0.7),
          borderRadius: BorderRadius.circular(6),
          border: Border(left: BorderSide(color: light ? cs.onPrimary.withValues(alpha: 0.6) : cs.primary, width: 2.5)),
        ),
        child: Text.rich(
          TextSpan(children: [
            TextSpan(text: l.quoteWho(who), style: const TextStyle(fontWeight: FontWeight.w600)),
            TextSpan(text: plainPreview(quote.text)),
          ]),
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: 12.5, color: color, height: 1.35),
        ),
      ),
    );
  }
}

// --- images and files ------------------------------------------------------------------

/// A message's pictures: one shown large, several as thumbnails. A tap opens them full screen.
class ChatImages extends ConsumerWidget {
  const ChatImages({super.key, required this.images, this.max = 220, this.alignEnd = false});

  final List<ChatImage> images;
  final double max;
  final bool alignEnd;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (images.isEmpty) return const SizedBox.shrink();
    final api = ref.watch(currentLinkProvider)?.api;
    final cs = Theme.of(context).colorScheme;
    Size sizeOf(ChatImage i) {
      if (images.length > 1) return Size.square(max < 110 ? max : 110);
      final a = i.aspect;
      return a >= 1 ? Size(max, max / a) : Size(max * a, max);
    }

    return Wrap(
      alignment: alignEnd ? WrapAlignment.end : WrapAlignment.start,
      spacing: 6,
      runSpacing: 6,
      children: [
        for (var n = 0; n < images.length; n++)
          GestureDetector(
            onTap: api == null ? null : () => openImages(context, api, images, n),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(10),
              child: Container(
                width: sizeOf(images[n]).width,
                height: sizeOf(images[n]).height,
                color: cs.surfaceContainerHighest,
                child: api == null
                    ? null
                    : Image.network(
                        api.resolve(images[n].url).toString(),
                        headers: api.headers,
                        fit: BoxFit.cover,
                        gaplessPlayback: true,
                        errorBuilder: (_, _, _) => Icon(Icons.broken_image_outlined, color: cs.outline),
                      ),
              ),
            ),
          ),
      ],
    );
  }
}

/// The files a person's message references: a chip each.
class FileChips extends StatelessWidget {
  const FileChips({super.key, required this.files, this.alignEnd = false});

  final List<FileRef> files;
  final bool alignEnd;

  @override
  Widget build(BuildContext context) {
    if (files.isEmpty) return const SizedBox.shrink();
    final cs = Theme.of(context).colorScheme;
    return Wrap(
      alignment: alignEnd ? WrapAlignment.end : WrapAlignment.start,
      spacing: 6,
      runSpacing: 6,
      children: [
        for (final f in files)
          Tooltip(
            message: f.path.isNotEmpty ? f.path : f.name,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              decoration: BoxDecoration(border: Border.all(color: cs.outlineVariant), borderRadius: BorderRadius.circular(8)),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(Icons.insert_drive_file_outlined, size: 14, color: cs.onSurfaceVariant),
                const SizedBox(width: 4),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 220),
                  child: Text(f.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: cs.onSurface)),
                ),
              ]),
            ),
          ),
      ],
    );
  }
}

/// The file a bot handed over is not there now.
class DeliveredGone implements Exception {
  const DeliveredGone();
}

/// A file name safe to write: no folders, no leading dots.
String safeFileName(String name) {
  final n = name.replaceAll(RegExp(r'[/\\\x00-\x1f]'), '_').replaceFirst(RegExp(r'^\.+'), '').trim();
  return n.isEmpty ? 'file' : n;
}

/// A handed-over file, kept on this phone once downloaded (in its temporary folder, which the system may clear). Tapped
/// again, the computer is asked whether the file changed since (`If-None-Match` with the copy's ETag): it is sent again
/// only if it did. With the computer out of reach, the copy here is used. [progress] says how far a download got.
Future<File> downloadDelivered(BotsApi api, Delivered f, {void Function(int got, int total)? progress, Directory? root}) async {
  final base = root ?? await getTemporaryDirectory();
  final dir = Directory('${base.path}/delivered/${Uri.encodeComponent(f.sessionId)}-${f.seq}-${f.index}');
  final file = File('${dir.path}/${safeFileName(f.name)}');
  // The ETag of the copy, written once it is whole (a file name never starts with a dot).
  final tag = File('${dir.path}/.etag');
  final kept = await file.exists() && await tag.exists() ? (await tag.readAsString()).trim() : '';
  StreamedAnswer answer;
  try {
    answer = await api.open(f.route, extra: {if (kept.isNotEmpty) 'if-none-match': kept});
  } on ApiException catch (e) {
    if (kept.isNotEmpty && e.failure == ApiFailure.unreachable) return file;
    rethrow;
  }
  void drain() => unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
  if (answer.status == 304 && kept.isNotEmpty) {
    drain();
    return file;
  }
  if (answer.status == 404) {
    drain();
    if (await dir.exists()) await dir.delete(recursive: true).then((_) {}, onError: (Object _) {});
    throw const DeliveredGone();
  }
  if (answer.status != 200) {
    drain();
    throw ApiException(ApiFailure.badResponse, 'HTTP ${answer.status}', answer.status);
  }
  await dir.create(recursive: true);
  if (await tag.exists()) await tag.delete();
  final part = File('${file.path}.part');
  final total = int.tryParse(answer.headers['content-length'] ?? '') ?? 0;
  final sink = part.openWrite();
  var got = 0;
  try {
    await for (final chunk in answer.body) {
      sink.add(chunk);
      got += chunk.length;
      progress?.call(got, total);
    }
    await sink.close();
  } catch (_) {
    await sink.close().then((_) {}, onError: (Object _) {});
    await part.delete().then((_) {}, onError: (Object _) {});
    rethrow;
  }
  await part.rename(file.path);
  // A Bots before 0.24.1 sends no ETag: its files are downloaded each time.
  final etag = answer.headers['etag']?.trim() ?? '';
  if (etag.isNotEmpty) await tag.writeAsString(etag);
  return file;
}

/// The files a bot handed over with a message: a card each; a tap downloads one and opens the share sheet (to save
/// it in Files, open it in an app, send it on).
class DeliveredCards extends StatelessWidget {
  const DeliveredCards({super.key, required this.files});

  final List<Delivered> files;

  @override
  Widget build(BuildContext context) {
    if (files.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [for (final f in files) Padding(padding: const EdgeInsets.only(top: 6), child: DeliveredCard(file: f))],
    );
  }
}

class DeliveredCard extends ConsumerStatefulWidget {
  const DeliveredCard({super.key, required this.file});

  final Delivered file;

  @override
  ConsumerState<DeliveredCard> createState() => _DeliveredCardState();
}

class _DeliveredCardState extends ConsumerState<DeliveredCard> {
  /// '', 'busy', 'gone' or 'failed'.
  String _state = '';
  double? _progress;

  Future<void> _go() async {
    final api = ref.read(currentLinkProvider)?.api;
    if (api == null || _state == 'busy' || _state == 'gone' || widget.file.missing) return;
    final box = context.findRenderObject() as RenderBox?;
    final origin = box == null ? null : box.localToGlobal(Offset.zero) & box.size;
    setState(() {
      _state = 'busy';
      _progress = null;
    });
    try {
      final file = await downloadDelivered(api, widget.file, progress: (got, total) {
        if (mounted && total > 0) setState(() => _progress = got / total);
      });
      if (!mounted) return;
      setState(() => _state = '');
      await SharePlus.instance.share(ShareParams(files: [XFile(file.path)], sharePositionOrigin: origin));
    } on DeliveredGone {
      if (mounted) setState(() => _state = 'gone');
    } catch (_) {
      if (!mounted) return;
      setState(() => _state = 'failed');
      Timer(const Duration(seconds: 4), () {
        if (mounted && _state == 'failed') setState(() => _state = '');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final f = widget.file;
    final gone = f.missing || _state == 'gone';
    final sub = gone
        ? l.deliveredGone
        : _state == 'busy'
            ? l.downloading
            : _state == 'failed'
                ? l.deliveredSaveFailed
                : (f.description.trim().isNotEmpty ? f.description.trim() : l.deliveredShareHint);
    return Material(
      color: cs.surfaceContainerLow,
      shape: RoundedRectangleBorder(side: BorderSide(color: cs.outlineVariant), borderRadius: BorderRadius.circular(10)),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: gone ? null : _go,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 340),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 8, 6, 8),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.description_outlined, size: 22, color: gone ? cs.outline : cs.onSurfaceVariant),
                const SizedBox(width: 8),
                Flexible(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(f.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5, color: gone ? cs.outline : cs.onSurface)),
                      Text(sub, maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: gone || _state == 'failed' ? cs.error : cs.onSurfaceVariant)),
                      if (_state == 'busy') Padding(padding: const EdgeInsets.only(top: 4), child: LinearProgressIndicator(value: _progress, minHeight: 2)),
                    ],
                  ),
                ),
                const SizedBox(width: 4),
                if (!gone)
                  _state == 'busy'
                      ? const Padding(padding: EdgeInsets.all(8), child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)))
                      : Padding(padding: const EdgeInsets.all(6), child: Icon(Icons.ios_share, size: 18, color: cs.primary, semanticLabel: l.deliveredSave)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

// --- working ------------------------------------------------------------------------------

/// Rebuilds every second while shown, so running times tick between updates.
class Ticking extends StatefulWidget {
  const Ticking({super.key, required this.builder});

  final WidgetBuilder builder;

  @override
  State<Ticking> createState() => _TickingState();
}

class _TickingState extends State<Ticking> {
  late final Timer _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.builder(context);
}

/// The working row at the end of a chat or on a task: the bot, what it does now and for how long, then the step and
/// the turn's time so far. Without an activity yet it says the bot works.
class WorkingRow extends ConsumerWidget {
  const WorkingRow({super.key, this.bot, this.activity, this.label});

  final Bot? bot;
  final Activity? activity;

  /// Instead of the activity's words (a thread replying).
  final String? label;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final api = ref.watch(currentLinkProvider)?.api;
    return Ticking(builder: (context) {
      final now = ref.read(botsProvider).hostNow;
      final a = activity;
      final dots = '.' * (1 + (appNow().second % 3));
      final words = label ?? (a == null ? l.workingPlain : '${activityLine(l, a)} · ${fmtElapsed(l, now - (a.stepAt > 0 ? a.stepAt : now))}');
      final total = a != null && (a.steps > 1 || a.stepAt - a.startedAt > 2000) ? l.liveTotal(a.steps < 1 ? 1 : a.steps, fmtElapsed(l, now - (a.startedAt > 0 ? a.startedAt : now))) : '';
      return Padding(
        padding: const EdgeInsets.fromLTRB(0, 10, 0, 4),
        child: Row(
          children: [
            SizedBox(width: 34, child: bot == null ? null : Center(child: BotAvatarView(bot: bot!, api: api, size: 24))),
            const SizedBox(width: 6),
            if (bot != null) ...[Text(bot!.displayName, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5)), const SizedBox(width: 8)],
            Expanded(
              child: Text('$words $dots', maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 13.5, color: cs.primary)),
            ),
            if (total.isNotEmpty) ...[
              const SizedBox(width: 8),
              Text(total, style: TextStyle(fontSize: 11.5, color: cs.outline, fontFeatures: const [FontFeature.tabularFigures()])),
            ],
          ],
        ),
      );
    });
  }
}

/// A working task's chip, alive: what its conversation does now.
class LiveChip extends ConsumerWidget {
  const LiveChip(this.activity, {super.key});

  final Activity activity;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    return Ticking(builder: (context) {
      final now = ref.read(botsProvider).hostNow;
      final a = activity;
      return Tag('${activityLine(l, a)} · ${fmtElapsed(l, now - (a.stepAt > 0 ? a.stepAt : now))}', color: okColor(context), dot: true);
    });
  }
}

// --- tasks in a chat ---------------------------------------------------------------------

void openTask(BuildContext context, String id) {
  if (id.isEmpty) return;
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => TaskPage(ticketId: id))));
}

/// A task named in a chat: its bot, title and stage; a tap opens it.
class TaskCard extends ConsumerWidget {
  const TaskCard({super.key, required this.id, this.botId = '', this.title = ''});

  final String id;
  final String botId;
  final String title;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final view = ref.watch(ticketProvider(id).select((d) => d.view));
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final live = s?.taskLive[id];
    final bot = s?.bot(view?.row.botId ?? botId);
    final api = ref.watch(currentLinkProvider)?.api;
    final name = view != null ? taskTitle(l, view.row.title) : (title.isNotEmpty ? title : l.untitledTask);
    return Material(
      color: cs.surfaceContainerLow,
      shape: RoundedRectangleBorder(side: BorderSide(color: cs.outlineVariant), borderRadius: BorderRadius.circular(10)),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () => openTask(context, id),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
            children: [
              if (bot != null) ...[BotAvatarView(bot: bot, api: api, size: 20), const SizedBox(width: 8)],
              Expanded(child: Text(name, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5))),
              const SizedBox(width: 6),
              if (view != null && view.row.asking)
                TaskChip(view.row)
              else if (live != null && (view == null || view.row.stage == 'working'))
                Flexible(child: LiveChip(live.activity))
              else if (view != null)
                StageChip(view.row.stage),
              Icon(Icons.chevron_right, size: 18, color: cs.outline),
            ],
          ),
        ),
      ),
    );
  }
}

// --- rows of a chat ---------------------------------------------------------------------

/// Between two days of a chat.
class DayDivider extends StatelessWidget {
  const DayDivider({super.key, required this.at});

  final int at;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(children: [
        Expanded(child: Divider(color: cs.outlineVariant.withValues(alpha: 0.6), height: 1)),
        Padding(padding: const EdgeInsets.symmetric(horizontal: 10), child: Text(fmtDay(context, at), style: TextStyle(fontSize: 11.5, color: cs.outline))),
        Expanded(child: Divider(color: cs.outlineVariant.withValues(alpha: 0.6), height: 1)),
      ]),
    );
  }
}

/// A new topic started.
class TopicDivider extends StatelessWidget {
  const TopicDivider({super.key, required this.m});

  final Message m;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final reason = switch (m.text) {
      'manual' => l.topicReasonManual,
      'idle' => l.topicReasonIdle,
      'context' => l.topicReasonContext,
      _ => m.text,
    };
    return Padding(
      padding: const EdgeInsets.fromLTRB(0, 14, 0, 8),
      child: Row(children: [
        Expanded(child: Divider(color: cs.primary.withValues(alpha: 0.35), height: 1)),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          child: Text('+ ${l.topicDivider(reason)}  ${fmtClock(context, m.at)}', style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: cs.primary)),
        ),
        Expanded(child: Divider(color: cs.primary.withValues(alpha: 0.35), height: 1)),
      ]),
    );
  }
}

/// The link under a message that has a thread: how many replies, new ones, and "Replying…" while it answers.
class ThreadBar extends StatelessWidget {
  const ThreadBar({super.key, required this.m, required this.facts, required this.onOpen});

  final Message m;
  final ThreadFacts facts;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final mine = m.from == 'user';
    final count = facts.count == 0 ? l.threadWord : (facts.count == 1 ? l.threadReplyOne : l.threadReplies(facts.count));
    return Align(
      alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
      child: Padding(
        padding: EdgeInsets.only(left: mine ? 0 : 40, top: 3, bottom: 2),
        child: Material(
          color: cs.primary.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            borderRadius: BorderRadius.circular(14),
            onTap: onOpen,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(Icons.forum_outlined, size: 14, color: cs.primary),
                const SizedBox(width: 5),
                Text(count, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.primary)),
                if (facts.unread > 0) ...[const SizedBox(width: 6), Tag(l.threadUnread(facts.unread), color: cs.error)],
                if (facts.running) ...[const SizedBox(width: 6), Tag(l.threadRunning, color: cs.primary, dot: true)],
                const SizedBox(width: 2),
                Icon(Icons.chevron_right, size: 16, color: cs.primary),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

/// What a row of a chat can do: reply (opens or quotes its thread), open a task, send a failed one again.
class RowActions {
  const RowActions({this.onReply, this.onQuoteTap, this.onRetry});

  final void Function(Message m)? onReply;
  final void Function(Message m)? onQuoteTap;
  final void Function(Message m)? onRetry;
}

/// Long-press on a message: reply, copy, open its task.
Future<void> showMessageMenu(BuildContext context, Message m, RowActions actions) async {
  final l = AppLocalizations.of(context);
  final canReply = actions.onReply != null && !m.local;
  final hasText = m.text.trim().isNotEmpty;
  if (!canReply && !hasText && m.ticket.isEmpty) return;
  unawaited(HapticFeedback.selectionClick());
  await showModalBottomSheet<void>(
    context: context,
    showDragHandle: true,
    builder: (sheet) => SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        if (canReply)
          ListTile(
            leading: const Icon(Icons.reply),
            title: Text(l.replyAction),
            onTap: () {
              Navigator.pop(sheet);
              actions.onReply!(m);
            },
          ),
        if (hasText)
          ListTile(
            leading: const Icon(Icons.copy),
            title: Text(l.copyText),
            onTap: () {
              Navigator.pop(sheet);
              unawaited(Clipboard.setData(ClipboardData(text: m.text)));
              ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(l.copied), duration: const Duration(seconds: 1)));
            },
          ),
        if (m.ticket.isNotEmpty)
          ListTile(
            leading: const Icon(Icons.task_alt),
            title: Text(l.openTask),
            onTap: () {
              Navigator.pop(sheet);
              openTask(context, m.ticket);
            },
          ),
      ]),
    ),
  );
}

/// One row of a chat as a widget.
class ChatRowView extends ConsumerWidget {
  const ChatRowView({super.key, required this.row, required this.botId, required this.actions, this.onOpenThread});

  final ChatRow row;
  final String botId;
  final RowActions actions;
  final void Function(String rootId)? onOpenThread;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final r = row;
    return switch (r) {
      DayRow() => DayDivider(at: r.at),
      TopicRow() => TopicDivider(m: r.m),
      TrafficRow() => TrafficGroup(items: r.items, level: ref.watch(botsProvider.select((v) => v.state?.botMessages ?? 'line'))),
      ThreadBarRow() => ThreadBar(m: r.m, facts: r.facts, onOpen: () => onOpenThread?.call(r.m.id)),
      MessageRow() => GestureDetector(
          behavior: HitTestBehavior.opaque,
          onLongPress: () => unawaited(showMessageMenu(context, r.m, actions)),
          child: r.m.mine ? UserMessage(row: r, botId: botId, actions: actions) : BotMessage(row: r, botId: botId, actions: actions),
        ),
    };
  }
}

class _Header extends StatelessWidget {
  const _Header({required this.children, this.end = false});

  final List<Widget> children;
  final bool end;

  @override
  Widget build(BuildContext context) => Wrap(
        alignment: end ? WrapAlignment.end : WrapAlignment.start,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 6,
        runSpacing: 2,
        children: children,
      );
}

class _Link extends StatelessWidget {
  const _Link(this.label, this.onTap);

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => GestureDetector(
        onTap: onTap,
        child: Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Theme.of(context).colorScheme.primary)),
      );
}

/// The person's message, on the right.
class UserMessage extends ConsumerWidget {
  const UserMessage({super.key, required this.row, required this.botId, required this.actions});

  final MessageRow row;
  final String botId;
  final RowActions actions;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final m = row.m;
    final s = ref.watch(botsProvider.select((v) => v.state));
    final to = partyOf(l, s, m.to);
    final time = fmtClock(context, m.at);
    final worded = m.text.trim().isNotEmpty || row.quote != null;
    final faint = TextStyle(fontSize: 11.5, color: cs.outline);
    final width = MediaQuery.sizeOf(context).width * 0.78;
    final dim = m.local && !m.failed;
    return Padding(
      padding: EdgeInsets.only(top: row.grouped ? 2 : 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          if (!row.grouped || row.moved || m.card != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 3),
              child: _Header(end: true, children: [
                if (row.moved) Tag(l.movedIn, color: cs.outline, icon: Icons.layers_outlined),
                if (m.via.isNotEmpty) Tag(l.viaChannel(channelName(l, m.via), m.who.isNotEmpty ? m.who : l.you), color: cs.tertiary),
                Text(m.to != botId && to.kind == PartyKind.bot ? '${l.toName(to.name)} · $time' : time, style: faint),
                if (m.ticket.isNotEmpty) _Link(l.openTask, () => openTask(context, m.ticket)),
              ]),
            ),
          if (m.images.isNotEmpty)
            Opacity(
              opacity: dim ? 0.8 : 1,
              child: Padding(padding: const EdgeInsets.only(bottom: 4), child: ChatImages(images: m.images, alignEnd: true)),
            ),
          if (worded)
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: width),
              child: Opacity(
                opacity: dim ? 0.8 : 1,
                child: Container(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
                  decoration: BoxDecoration(
                    color: cs.primary,
                    borderRadius: const BorderRadius.only(topLeft: Radius.circular(16), topRight: Radius.circular(16), bottomLeft: Radius.circular(16), bottomRight: Radius.circular(4)),
                    border: m.failed ? Border.all(color: cs.error, width: 2) : null,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (row.quote != null)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 5),
                          child: QuoteLine(quote: row.quote!, light: true, onTap: actions.onQuoteTap == null ? null : () => actions.onQuoteTap!(m)),
                        ),
                      if (m.text.trim().isNotEmpty)
                        Folded(
                          text: m.text,
                          lines: 14,
                          toggleColor: cs.onPrimary,
                          child: Text(m.text, style: TextStyle(color: cs.onPrimary, fontSize: 15, height: 1.4)),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          if (m.files.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4), child: FileChips(files: m.files, alignEnd: true)),
          if (m.failed)
            Padding(
              padding: const EdgeInsets.only(top: 3),
              child: Row(mainAxisSize: MainAxisSize.min, children: [
                Icon(Icons.error_outline, size: 13, color: cs.error),
                const SizedBox(width: 4),
                Text(l.msgFailed, style: TextStyle(fontSize: 12, color: cs.error)),
                if (actions.onRetry != null) ...[
                  const SizedBox(width: 8),
                  GestureDetector(
                    onTap: () => actions.onRetry!(m),
                    child: Text(l.resend, style: TextStyle(fontSize: 12, color: cs.error, fontWeight: FontWeight.w700)),
                  ),
                ],
              ]),
            )
          else if (m.pending)
            Padding(padding: const EdgeInsets.only(top: 3), child: Text(l.msgPending, style: faint)),
        ],
      ),
    );
  }
}

/// A bot speaking to the person, on the left: no bubble, full-strength text as Markdown.
class BotMessage extends ConsumerWidget {
  const BotMessage({super.key, required this.row, required this.botId, required this.actions});

  final MessageRow row;
  final String botId;
  final RowActions actions;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final m = row.m;
    final s = ref.watch(botsProvider.select((v) => v.state));
    final from = partyOf(l, s, m.from);
    final to = partyOf(l, s, m.to);
    final report = messageReport(m);
    final notice = messageNotice(m);
    final choices = m.notSent ? m.choices.where((c) => c.contains(':')).toList() : const <String>[];
    final unsent = m.notSent && choices.isEmpty && m.delivered.isNotEmpty;
    final worker = m.kind == 'reply' && m.from != botId && from.kind == PartyKind.bot && m.ticket.isNotEmpty;
    final faint = TextStyle(fontSize: 11.5, color: cs.outline);
    return Padding(
      padding: EdgeInsets.only(top: row.grouped ? 4 : 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(width: 30, child: row.grouped ? null : PartyAvatar(party: from, size: 30)),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (!row.grouped)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 3),
                    child: _Header(children: [
                      if (row.moved) Tag(l.movedIn, color: cs.outline, icon: Icons.layers_outlined),
                      Text(from.name, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13.5)),
                      if (from.bot != null) Text('@${from.bot!.handle}', style: faint),
                      if (m.to != 'user' && to.kind == PartyKind.bot && m.to != botId) Text('→ ${to.name}', style: faint),
                      Text(fmtClock(context, m.at), style: faint),
                      if (m.via.isNotEmpty) Tag('→ ${channelName(l, m.via)}', color: cs.tertiary),
                      if (report.isNotEmpty && report != 'done') ReportChip(report),
                      if (notice.isNotEmpty) StageChip(notice),
                      if (m.ticket.isNotEmpty) _Link(l.openTask, () => openTask(context, m.ticket)),
                    ]),
                  ),
                if (row.quote != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: QuoteLine(quote: row.quote!, onTap: actions.onQuoteTap == null ? null : () => actions.onQuoteTap!(m)),
                  ),
                if (m.error.isNotEmpty)
                  Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Padding(padding: const EdgeInsets.only(top: 2), child: Icon(Icons.error_outline, size: 14, color: cs.error)),
                    const SizedBox(width: 6),
                    Expanded(child: Text(m.text, style: TextStyle(fontSize: 13.5, color: cs.error, height: 1.45))),
                  ])
                else if (m.text.trim().isNotEmpty || m.delivered.isEmpty)
                  Folded(text: m.text, lines: 24, child: MarkdownText(m.text, style: const TextStyle(fontSize: 15))),
                if (m.images.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 6), child: ChatImages(images: m.images)),
                if (unsent) Padding(padding: const EdgeInsets.only(top: 4), child: Text(l.deliveredNotSent, style: faint)),
                DeliveredCards(files: m.delivered),
                if (choices.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 4),
                    child: Text(l.notSentChats(choices.map((k) => channelName(l, k.split(':').first)).join(l.listSep)), style: faint),
                  ),
                if (worker && !row.grouped) Padding(padding: const EdgeInsets.only(top: 6), child: TaskCard(id: m.ticket, botId: m.from)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Consecutive messages between bots, as one quiet group at the team's level of detail.
class TrafficGroup extends StatelessWidget {
  const TrafficGroup({super.key, required this.items, required this.level});

  final List<(Message, bool)> items;
  final String level;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    var lastTime = '';
    return Container(
      margin: const EdgeInsets.only(top: 8, left: 40),
      padding: const EdgeInsets.fromLTRB(10, 4, 8, 4),
      decoration: BoxDecoration(border: Border(left: BorderSide(color: cs.outlineVariant, width: 2))),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final (m, added) in items)
            Builder(builder: (context) {
              final time = fmtClock(context, m.at);
              final show = time != lastTime;
              lastTime = time;
              return TrafficItem(m: m, added: added, level: level, time: show ? time : '');
            }),
        ],
      ),
    );
  }
}

/// One message between bots. `line`: who to whom, the task's title (or the first sentence), its stage and the time;
/// a tap opens the task, or unfolds a message without one. `short`: and two lines of the text. `full`: the whole
/// text, and a delegation's task card.
class TrafficItem extends ConsumerStatefulWidget {
  const TrafficItem({super.key, required this.m, required this.added, required this.level, required this.time});

  final Message m;
  final bool added;
  final String level;
  final String time;

  @override
  ConsumerState<TrafficItem> createState() => _TrafficItemState();
}

class _TrafficItemState extends ConsumerState<TrafficItem> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final m = widget.m;
    final s = ref.watch(botsProvider.select((v) => v.shown));
    final from = partyOf(l, s, m.from);
    final to = partyOf(l, s, m.to);
    final ticketId = m.ticket;
    final report = messageReport(m);
    final notice = messageNotice(m);
    final added = ticketId.isNotEmpty && report.isEmpty && notice.isEmpty && widget.added;
    final delegation = ticketId.isNotEmpty && report.isEmpty && notice.isEmpty && !added;
    final view = delegation ? ref.watch(ticketProvider(ticketId).select((d) => d.view)) : null;
    final live = delegation ? s?.taskLive[ticketId] : null;
    final stage = view?.row.stage ?? (live != null ? 'working' : '');
    final subject = delegation ? (view != null && view.row.title.trim().isNotEmpty ? view.row.title.trim() : firstLine(m.text)) : firstSentence(m.text);
    final full = widget.level == 'full' || _open;
    final Widget? chip = notice.isNotEmpty
        ? StageChip(notice)
        : report.isNotEmpty
            ? ReportChip(report)
            : m.kind == 'system'
                ? Tag(l.scheduled, color: warnColor(context))
                : added
                    ? Tag(l.addedToTask, color: cs.outline)
                    : delegation
                        ? (view != null && view.row.asking
                            ? TaskChip(view.row)
                            : live != null && (stage.isEmpty || stage == 'working')
                                ? LiveChip(live.activity)
                                : StageChip(stage))
                        : null;
    final faint = TextStyle(fontSize: 11.5, color: cs.outline);
    final who = [
      PartyAvatar(party: from, size: 16),
      const SizedBox(width: 4),
      Text(from.name, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
      Padding(padding: const EdgeInsets.symmetric(horizontal: 3), child: Icon(Icons.arrow_forward, size: 11, color: cs.outline)),
      PartyAvatar(party: to, size: 16),
      const SizedBox(width: 4),
      Text(to.name, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
    ];
    void tap() {
      if (ticketId.isNotEmpty) {
        openTask(context, ticketId);
      } else {
        setState(() => _open = !_open);
      }
    }

    if (full) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(children: [
              ...who,
              const Spacer(),
              if (chip != null) Flexible(child: chip),
              if (ticketId.isNotEmpty && !delegation) ...[const SizedBox(width: 6), _Link(l.openTask, () => openTask(context, ticketId))],
              if (_open && widget.level != 'full') ...[const SizedBox(width: 6), _Link(l.showLess, () => setState(() => _open = false))],
              const SizedBox(width: 6),
              Text(widget.time, style: faint),
            ]),
            const SizedBox(height: 4),
            if (delegation) Padding(padding: const EdgeInsets.only(bottom: 6), child: TaskCard(id: ticketId, botId: m.to, title: firstLine(m.text))),
            Folded(text: m.text, lines: 6, child: MarkdownText(m.text, style: const TextStyle(fontSize: 13.5))),
            if (m.images.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4), child: ChatImages(images: m.images, max: 96)),
            if (m.files.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4), child: FileChips(files: m.files)),
            DeliveredCards(files: m.delivered),
          ],
        ),
      );
    }
    final short = widget.level == 'short' && m.text.trim().isNotEmpty;
    final ownTitle = delegation && view != null && view.row.title.trim().isNotEmpty && !m.text.trim().startsWith(view.row.title.trim().replaceAll(RegExp(r'…$'), '').trimRight());
    final lineSubject = short && !ownTitle ? '' : subject;
    return InkWell(
      onTap: tap,
      borderRadius: BorderRadius.circular(6),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(children: [
              ...who,
              const SizedBox(width: 6),
              Expanded(child: Text(lineSubject, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant))),
              if (chip != null) ...[const SizedBox(width: 6), Flexible(child: chip)],
              const SizedBox(width: 6),
              Text(widget.time, style: faint),
            ]),
            if (short)
              Padding(
                padding: const EdgeInsets.only(top: 2, left: 20),
                child: Text(m.text.trim(), maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant, height: 1.4)),
              ),
            if (widget.level != 'line' && m.images.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4, left: 20), child: ChatImages(images: m.images, max: 56)),
            if (widget.level != 'line' && m.files.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 4, left: 20), child: FileChips(files: m.files)),
            if (widget.level != 'line' && m.delivered.isNotEmpty) Padding(padding: const EdgeInsets.only(left: 20), child: DeliveredCards(files: m.delivered)),
          ],
        ),
      ),
    );
  }
}
