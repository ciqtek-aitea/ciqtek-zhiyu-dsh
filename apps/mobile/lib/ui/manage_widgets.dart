// Pieces the management pages share (teams, a bot's profile, apps, scheduled tasks, memory, usage, settings): rows of
// a settings list, a text editor of its own, confirming, saying how a change went.

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../l10n/app_localizations.dart';

/// Pushes [page] as a page of its own.
Future<T?> push<T>(BuildContext context, Widget page, {bool dialog = false}) =>
    Navigator.of(context).push<T>(MaterialPageRoute<T>(fullscreenDialog: dialog, builder: (_) => page));

/// Says how a change went: [ok] when [why] is null, else the Host's reason (or that it did not work).
void sayDone(BuildContext context, String? why, String ok) {
  final l = AppLocalizations.of(context);
  final cs = Theme.of(context).colorScheme;
  ScaffoldMessenger.maybeOf(context)
    ?..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(why == null ? ok : (why.isNotEmpty ? why : l.actionFailed)), backgroundColor: why == null ? null : cs.error));
}

/// Asks before something that cannot be undone; true when the person agreed.
Future<bool> confirmAction(BuildContext context, {required String title, String body = '', required String action, bool danger = true}) async {
  final l = AppLocalizations.of(context);
  final ok = await showDialog<bool>(
    context: context,
    builder: (d) => AlertDialog(
      title: Text(title),
      content: body.isEmpty ? null : Text(body),
      actions: [
        TextButton(onPressed: () => Navigator.pop(d, false), child: Text(l.cancel)),
        FilledButton(
          style: danger ? FilledButton.styleFrom(backgroundColor: Theme.of(d).colorScheme.error) : null,
          onPressed: () => Navigator.pop(d, true),
          child: Text(action),
        ),
      ],
    ),
  );
  return ok ?? false;
}

/// A row of a settings list: its title, what it is set to, a chevron when it opens something.
class ValueRow extends StatelessWidget {
  const ValueRow({super.key, required this.title, this.value = '', this.subtitle, this.leading, this.onTap, this.trailing, this.danger = false, this.maxLines = 1});

  final String title;
  final String value;
  final String? subtitle;
  final Widget? leading;
  final VoidCallback? onTap;
  final Widget? trailing;
  final bool danger;

  /// How many lines [subtitle] may take.
  final int maxLines;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return ListTile(
      onTap: onTap,
      leading: leading,
      minTileHeight: 52,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      title: Text(title, style: TextStyle(fontSize: 16, color: danger ? cs.error : cs.onSurface)),
      subtitle: subtitle == null || subtitle!.isEmpty ? null : Text(subtitle!, maxLines: maxLines, overflow: TextOverflow.ellipsis),
      trailing: trailing ??
          Row(mainAxisSize: MainAxisSize.min, children: [
            if (value.isNotEmpty)
              ConstrainedBox(
                constraints: BoxConstraints(maxWidth: MediaQuery.sizeOf(context).width * 0.42),
                child: Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 15, color: cs.onSurfaceVariant)),
              ),
            if (onTap != null) Icon(Icons.chevron_right_rounded, color: cs.outlineVariant),
          ]),
    );
  }
}

/// A row with a switch; [onChanged] null while it cannot change.
class SwitchRow extends StatelessWidget {
  const SwitchRow({super.key, required this.title, this.subtitle, required this.value, required this.onChanged, this.leading});

  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool>? onChanged;
  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    return SwitchListTile(
      value: value,
      onChanged: onChanged,
      secondary: leading,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      title: Text(title, style: const TextStyle(fontSize: 16)),
      subtitle: subtitle == null || subtitle!.isEmpty ? null : Text(subtitle!),
    );
  }
}

/// Grey words under a group, as iOS explains a setting.
class GroupFooter extends StatelessWidget {
  const GroupFooter(this.text, {super.key});

  final String text;

  @override
  Widget build(BuildContext context) {
    if (text.isEmpty) return const SizedBox(height: 4);
    return Padding(
      padding: const EdgeInsets.fromLTRB(32, 6, 28, 4),
      child: Text(text, style: TextStyle(fontSize: 12.5, height: 1.45, color: Theme.of(context).colorScheme.onSurfaceVariant)),
    );
  }
}

/// A page's words when there is nothing to show.
class EmptyNote extends StatelessWidget {
  const EmptyNote({super.key, required this.icon, required this.title, this.body = ''});

  final IconData icon;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(32, 48, 32, 24),
      child: Column(children: [
        Icon(icon, size: 40, color: cs.outline),
        const SizedBox(height: 12),
        Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
        if (body.isNotEmpty) ...[
          const SizedBox(height: 6),
          Text(body, textAlign: TextAlign.center, style: TextStyle(fontSize: 13.5, height: 1.5, color: cs.onSurfaceVariant)),
        ],
      ]),
    );
  }
}

/// Loading, failed (with a retry), or [data]'s page.
class AsyncBody<T> extends StatelessWidget {
  const AsyncBody({super.key, required this.value, required this.data, required this.onRetry});

  final AsyncValue<T> value;
  final Widget Function(T data) data;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final v = value;
    if (v.hasValue) return data(v.requireValue);
    if (v.hasError) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(l.loadFailed, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            OutlinedButton(onPressed: onRetry, child: Text(l.retry)),
          ]),
        ),
      );
    }
    return const Center(child: CircularProgressIndicator());
  }
}

/// A page that edits one text: [title] over it, a Save in the bar. Pops with the new text, or null when left.
class TextEditPage extends StatefulWidget {
  const TextEditPage({super.key, required this.title, required this.initial, this.hint = '', this.help = '', this.multiline = false, this.maxLength, this.allowEmpty = false, this.keyboard});

  final String title;
  final String initial;
  final String hint;
  final String help;
  final bool multiline;
  final int? maxLength;
  final bool allowEmpty;
  final TextInputType? keyboard;

  @override
  State<TextEditPage> createState() => _TextEditPageState();
}

class _TextEditPageState extends State<TextEditPage> {
  late final _c = TextEditingController(text: widget.initial);

  @override
  void initState() {
    super.initState();
    _c.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  bool get _can => _c.text != widget.initial && (widget.allowEmpty || _c.text.trim().isNotEmpty);

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title),
        actions: [TextButton(onPressed: _can ? () => Navigator.pop(context, widget.multiline ? _c.text : _c.text.trim()) : null, child: Text(l.save))],
      ),
      body: ListView(padding: const EdgeInsets.fromLTRB(16, 12, 16, 32), children: [
        TextField(
          controller: _c,
          autofocus: true,
          keyboardType: widget.keyboard ?? (widget.multiline ? TextInputType.multiline : TextInputType.text),
          minLines: widget.multiline ? 10 : 1,
          maxLines: widget.multiline ? null : 1,
          maxLength: widget.maxLength,
          decoration: InputDecoration(hintText: widget.hint),
        ),
        if (widget.help.isNotEmpty) Padding(padding: const EdgeInsets.fromLTRB(4, 4, 4, 0), child: Text(widget.help, style: TextStyle(fontSize: 12.5, height: 1.45, color: cs.onSurfaceVariant))),
      ]),
    );
  }
}

/// Opens a [TextEditPage]; the new text, or null when nothing changed.
Future<String?> editText(BuildContext context, {required String title, required String initial, String hint = '', String help = '', bool multiline = false, int? maxLength, bool allowEmpty = false, TextInputType? keyboard}) =>
    push<String>(
      context,
      TextEditPage(title: title, initial: initial, hint: hint, help: help, multiline: multiline, maxLength: maxLength, allowEmpty: allowEmpty, keyboard: keyboard),
    );

/// A coloured square with an icon, as the More tab draws its rows.
class IconSquare extends StatelessWidget {
  const IconSquare({super.key, required this.icon, required this.color, this.size = 30});

  final IconData icon;
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) => Container(
        width: size,
        height: size,
        decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(size * 0.27)),
        child: Icon(icon, size: size * 0.6, color: Colors.white),
      );
}

/// Letters on a colour, as the catalog draws an app.
class LetterSquare extends StatelessWidget {
  const LetterSquare({super.key, required this.text, required this.color, this.size = 36});

  final String text;
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) => Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(size * 0.27)),
        child: Text(text, maxLines: 1, style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: size * (text.length > 2 ? 0.3 : 0.4))),
      );
}

/// A busy spinner the size of an icon.
const Widget kSmallSpinner = SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2));

/// Runs [work] while [setBusy] shows it, then says how it went.
Future<void> runAction(BuildContext context, Future<String?> Function() work, String ok, {void Function(bool busy)? setBusy}) async {
  setBusy?.call(true);
  final why = await work();
  setBusy?.call(false);
  if (context.mounted) sayDone(context, why, ok);
}

/// The list a management page scrolls: groups with room under the last one.
class ManageList extends StatelessWidget {
  const ManageList({super.key, required this.children, this.onRefresh});

  final List<Widget> children;
  final Future<void> Function()? onRefresh;

  @override
  Widget build(BuildContext context) {
    final list = ListView(padding: const EdgeInsets.only(top: 4, bottom: 40), children: children);
    final r = onRefresh;
    return r == null ? list : RefreshIndicator(onRefresh: r, child: list);
  }
}


