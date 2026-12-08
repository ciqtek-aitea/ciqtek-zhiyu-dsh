import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/timeline.dart';
import '../l10n/app_localizations.dart';

/// A message's pictures full screen, from [at]: swipe between them, pinch to zoom.
void openImages(BuildContext context, BotsApi api, List<ChatImage> images, int at) {
  unawaited(Navigator.of(context).push(MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => ImageViewer(api: api, images: images, at: at))));
}

class ImageViewer extends StatefulWidget {
  const ImageViewer({super.key, required this.api, required this.images, this.at = 0});

  final BotsApi api;
  final List<ChatImage> images;
  final int at;

  @override
  State<ImageViewer> createState() => _ImageViewerState();
}

class _ImageViewerState extends State<ImageViewer> {
  late final PageController _pages = PageController(initialPage: widget.at);
  late int _at = widget.at;

  @override
  void dispose() {
    _pages.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: widget.images.length > 1 ? Text(l.imageOf(_at + 1, widget.images.length), style: const TextStyle(fontSize: 15)) : null,
      ),
      body: PageView.builder(
        controller: _pages,
        itemCount: widget.images.length,
        onPageChanged: (i) => setState(() => _at = i),
        itemBuilder: (context, i) => InteractiveViewer(
          maxScale: 5,
          child: Center(
            child: Image.network(
              widget.api.resolve(widget.images[i].url).toString(),
              headers: widget.api.headers,
              fit: BoxFit.contain,
              errorBuilder: (_, _, _) => const Icon(Icons.broken_image_outlined, color: Colors.white54, size: 48),
            ),
          ),
        ),
      ),
    );
  }
}
