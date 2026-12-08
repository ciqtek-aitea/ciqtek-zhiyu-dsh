import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/display.dart';
import '../core/models.dart';

/// `#rrggbb` as a colour, or [fallback].
Color colorOf(String hex, Color fallback) {
  final m = RegExp(r'^#?([0-9a-fA-F]{6})$').firstMatch(hex.trim());
  return m == null ? fallback : Color(0xFF000000 | int.parse(m.group(1)!, radix: 16));
}

/// A bot's picture, or its initials on its colour; the picture comes through the same link with the same token.
class BotAvatarView extends StatelessWidget {
  const BotAvatarView({super.key, required this.bot, required this.api, this.size = 44});

  final Bot bot;
  /// Null while there is no link: the initials then.
  final BotsApi? api;
  final double size;

  @override
  Widget build(BuildContext context) {
    final bg = colorOf(bot.avatar.color, Theme.of(context).colorScheme.primary);
    final letters = Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
      child: Text(
        avatarLetters(bot),
        maxLines: 1,
        style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: size * 0.36),
      ),
    );
    final api = this.api;
    if (!bot.avatar.isImage || api == null) return letters;
    return ClipOval(
      child: Image.network(
        api.resolve(bot.avatar.url).toString(),
        headers: api.headers,
        width: size,
        height: size,
        fit: BoxFit.cover,
        gaplessPlayback: true,
        errorBuilder: (_, _, _) => letters,
      ),
    );
  }
}
