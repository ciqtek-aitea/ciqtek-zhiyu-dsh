import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/pdf_renderer.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/recruiting_models.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:dsh_bots/l10n/app_localizations.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/attachment_reader_controller.dart';
import 'package:dsh_bots/ui/resume_attachment_viewer_page.dart';
import 'package:dsh_bots/ui/theme.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

/// Valid 1x1 transparent PNG bytes so Image.memory renders cleanly in offline widget tests.
final Uint8List _kTinyPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
);

class _FakePdfRenderer implements PdfPageRenderer {
  int openCalls = 0;
  int renderCalls = 0;
  int closeCalls = 0;
  int pageCount = 2;
  final List<double> seenScales = [];

  @override
  Future<PdfDocumentInfo> open(String path) async {
    openCalls++;
    return PdfDocumentInfo(
      pageCount: pageCount,
      pages: List.generate(pageCount, (_) => const PdfPageSize(width: 595, height: 842)),
    );
  }

  @override
  Future<Uint8List> renderPage(String path, int pageIndex, {double scale = 2.0}) async {
    renderCalls++;
    seenScales.add(scale);
    return _kTinyPng;
  }

  @override
  Future<void> close(String path) async {
    closeCalls++;
  }
}

class _StreamingAttachmentApi extends FakeApi {
  _StreamingAttachmentApi() : super(sampleState());

  String etag = '"sha256-abc123"';
  List<int> payloadBytes = utf8.encode('%PDF-1.4 fake bytes');
  int statusOverride = 200;
  final List<Map<String, String>> seenOpenHeaders = [];
  int openCalls = 0;
  bool failNext401OneId = false;
  bool failNext401Device = false;
  bool fail501Bridge = false;

  @override
  Future<Object?> get(String path, {Map<String, String> extraHeaders = const {}}) async {
    if (fail501Bridge) {
      throw const ApiException(ApiFailure.badResponse, 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE', 501);
    }
    if (failNext401OneId) {
      failNext401OneId = false;
      throw const ApiException(ApiFailure.unauthorized, 'ONEID_SESSION_REQUIRED', 401);
    }
    if (failNext401Device) {
      failNext401Device = false;
      throw const ApiException(ApiFailure.unauthorized, 'DEVICE_UNAUTHORIZED', 401);
    }
    return super.get(path, extraHeaders: extraHeaders);
  }

  @override
  Future<StreamedAnswer> open(
    String path, {
    Future<void>? abort,
    String accept = '*/*',
    Map<String, String> extra = const {},
  }) async {
    openCalls++;
    seenOpenHeaders.add(Map<String, String>.from(extra));
    if (failNext401OneId) {
      failNext401OneId = false;
      throw const ApiException(ApiFailure.unauthorized, 'ONEID_SESSION_REQUIRED', 401);
    }
    if (failNext401Device) {
      failNext401Device = false;
      throw const ApiException(ApiFailure.unauthorized, 'DEVICE_UNAUTHORIZED', 401);
    }
    if (statusOverride != 200) {
      return StreamedAnswer(status: statusOverride, headers: const {}, body: const Stream<List<int>>.empty());
    }
    if (extra['if-none-match'] == etag) {
      return StreamedAnswer(
        status: 304,
        headers: {'etag': etag, 'content-type': 'application/pdf'},
        body: const Stream<List<int>>.empty(),
      );
    }
    return StreamedAnswer(
      status: 200,
      headers: {
        'etag': etag,
        'content-type': 'application/pdf',
        'content-length': '${payloadBytes.length}',
        'x-attachment-sha256': 'abc123',
      },
      body: Stream.value(payloadBytes),
    );
  }
}

void main() {
  group('E-MC-07: ResumeCacheManager security, 304 cache hit, 30MB cap, and background >5m purge', () {
    test('stores in isolated sandbox key, hits 304 on reopen, enforces 30MB limit, and purges after >5m background', () async {
      final tempDir = await Directory.systemTemp.createTemp('dsh_cache_test_');
      addTearDown(() async {
        if (await tempDir.exists()) await tempDir.delete(recursive: true);
      });

      var now = DateTime(2026, 12, 9, 10, 0, 0);
      final mgr = ResumeCacheManager(
        tempDirProvider: () async => tempDir,
        clock: () => now,
      );
      addTearDown(mgr.dispose);

      final api = _StreamingAttachmentApi();
      final recApi = RecruitingApi(api: api, cacheManager: mgr);

      // 1. First download populates sandbox cache + .etag
      final first = await recApi.downloadAttachment(
        actorSub: 'emp-001',
        computerId: 'comp-a',
        uid: 'lp_100',
        fileSha256: 'abc123',
      );
      expect(first.fromCache304, isFalse);
      expect(first.file.path, contains(ResumeCacheManager.cacheDirName));
      expect(await mgr.cachedFileCount(), 2); // .bin + .etag

      // 2. Second download sends If-None-Match and hits 304 fast reopen
      final second = await recApi.downloadAttachment(
        actorSub: 'emp-001',
        computerId: 'comp-a',
        uid: 'lp_100',
        fileSha256: 'abc123',
      );
      expect(second.fromCache304, isTrue);
      expect(api.seenOpenHeaders.last['if-none-match'], '"sha256-abc123"');

      // 3. Different computerId or actorSub gets a strictly isolated cache key (does NOT send old ETag)
      final otherUser = await recApi.downloadAttachment(
        actorSub: 'emp-002',
        computerId: 'comp-a',
        uid: 'lp_100',
        fileSha256: 'abc123',
      );
      expect(otherUser.fromCache304, isFalse);
      expect(api.seenOpenHeaders.last['if-none-match'], isNull);

      // 4. Hard 30MB cap rejects oversize streams and cleans up partial temp files
      final smallCapMgr = ResumeCacheManager(
        tempDirProvider: () async => tempDir,
        clock: () => now,
        maxBytes: 8,
      );
      addTearDown(smallCapMgr.dispose);
      await expectLater(
        smallCapMgr.fetchOrUseCached(
          actorSub: 'emp-001',
          computerId: 'comp-a',
          uid: 'lp_big',
          fileSha256: 'bigsha',
          openStream: (_, _) async => StreamedAnswer(
            status: 200,
            headers: const {'content-type': 'application/pdf'},
            body: Stream.value(List<int>.filled(16, 65)),
          ),
        ),
        throwsA(isA<ResumeCacheTooLargeException>()),
      );

      // 5. Background >5 minutes triggers automatic purgeAll on resume
      mgr.onAppBackgrounded();
      now = now.add(const Duration(minutes: 6));
      final purged = await mgr.onAppResumed();
      expect(purged, isTrue);
      expect(await mgr.cachedFileCount(), 0);
    });

    test('RecruitingApi retries once on 401 ONEID_SESSION_REQUIRED and purges cache on 401 DEVICE_UNAUTHORIZED', () async {
      final tempDir = await Directory.systemTemp.createTemp('dsh_api_auth_test_');
      addTearDown(() async {
        if (await tempDir.exists()) await tempDir.delete(recursive: true);
      });
      final mgr = ResumeCacheManager(tempDirProvider: () async => tempDir);
      addTearDown(mgr.dispose);
      final cacheDir = await mgr.cacheDirectory();
      await File('${cacheDir.path}${Platform.pathSeparator}cached.bin').writeAsBytes([9, 8, 7]);

      final api = _StreamingAttachmentApi();
      api.gets['recruiting/batches'] = () => {'ok': true, 'data': {'batches': []}};

      var currentToken = 'stale-token';
      var refreshCount = 0;
      var expiredCount = 0;
      var deviceRevokedCount = 0;

      final recApi = RecruitingApi(
        api: api,
        cacheManager: mgr,
        readOneIdAccessToken: () async => currentToken,
        refreshOneIdSession: () async {
          refreshCount++;
          currentToken = 'fresh-token';
          return true;
        },
        onOneIdSessionExpired: () async => expiredCount++,
        onDeviceUnauthorized: () async => deviceRevokedCount++,
      );

      // 1. 401 ONEID_SESSION_REQUIRED triggers single refresh & succeeds with fresh token
      api.failNext401OneId = true;
      await recApi.listBatches();
      expect(refreshCount, 1);
      expect(expiredCount, 0);
      expect(api.lastHeaders['recruiting/batches']?['x-oneid-access'], 'fresh-token');
      expect(await mgr.cachedFileCount(), 1);

      // 2. 401 DEVICE_UNAUTHORIZED immediately wipes cache & notifies revocation
      api.failNext401Device = true;
      await expectLater(
        recApi.listBatches(),
        throwsA(isA<RecruitingApiException>().having((e) => e.kind, 'kind', RecruitingErrorKind.deviceUnauthorized)),
      );
      expect(deviceRevokedCount, 1);
      expect(await mgr.cachedFileCount(), 0);

      // 3. 501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE maps to bridgeUnavailable
      api.fail501Bridge = true;
      await expectLater(
        recApi.listBatches(),
        throwsA(isA<RecruitingApiException>().having((e) => e.kind, 'kind', RecruitingErrorKind.bridgeUnavailable)),
      );
    });
  });

  group('E-MC-07: ResumeAttachmentViewerPage widget invariants', () {
    testWidgets('PDF viewer renders watermark, page indicator, zoom controls, privacy curtain, and ZERO share/export buttons', (tester) async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_viewer_pdf_test_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });
      final cacheMgr = ResumeCacheManager(tempDirProvider: () async => tempDir);
      addTearDown(cacheMgr.dispose);
      final fakePdf = _FakePdfRenderer()..pageCount = 2;
      final api = _StreamingAttachmentApi();
      final recApi = RecruitingApi(api: api, cacheManager: cacheMgr);

      const cand = RecruitingCandidateCard(
        uid: 'lu',
        name: '陆冰冰',
        platform: 'liepin',
        attachment: CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: '陆冰冰_简历.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1800000,
          sha256: 'e4f91a8c2d071234',
        ),
      );

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          resumeCacheManagerProvider.overrideWithValue(cacheMgr),
          pdfPageRendererProvider.overrideWithValue(fakePdf),
          recruitingApiProvider.overrideWithValue(recApi),
        ],
        child: MaterialApp(
          theme: appTheme(Brightness.light),
          localizationsDelegates: AppLocalizations.localizationsDelegates,
          supportedLocales: AppLocalizations.supportedLocales,
          home: const ResumeAttachmentViewerPage(candidate: cand),
        ),
      ));
      await settle(tester);

      expect(fakePdf.openCalls, 1);
      expect(fakePdf.renderCalls, greaterThanOrEqualTo(1));
      expect(find.text('Page 1 / 2'), findsOneWidget);
      expect(find.byKey(const Key('resume_watermark_layer')), findsOneWidget);
      expect(find.byKey(const Key('viewer_zoom_in')), findsOneWidget);
      expect(find.byKey(const Key('viewer_zoom_out')), findsOneWidget);

      // Zoom in works cleanly
      await tester.tap(find.byKey(const Key('viewer_zoom_in')));
      await tester.pump();
      expect(find.text('125%'), findsOneWidget);

      // Zero Share / Save / Export / Open-in controls anywhere in the viewer!
      expect(find.byIcon(Icons.share), findsNothing);
      expect(find.byIcon(Icons.share_rounded), findsNothing);
      expect(find.byIcon(Icons.ios_share), findsNothing);
      expect(find.byIcon(Icons.ios_share_rounded), findsNothing);
      expect(find.byIcon(Icons.download), findsNothing);
      expect(find.byIcon(Icons.download_rounded), findsNothing);
      expect(find.byIcon(Icons.open_in_new), findsNothing);
      expect(find.textContaining('Share'), findsNothing);
      expect(find.textContaining('Export'), findsNothing);
      expect(find.textContaining('分享'), findsNothing);

      // App switching to inactive/paused activates solid privacy curtain immediately
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      expect(find.byKey(const Key('resume_privacy_curtain')), findsOneWidget);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      expect(find.byKey(const Key('resume_privacy_curtain')), findsOneWidget);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle(tester);
      expect(find.byKey(const Key('resume_privacy_curtain')), findsNothing);

      await tester.pumpWidget(const SizedBox());
      expect(fakePdf.closeCalls, greaterThanOrEqualTo(1));
    });

    testWidgets('Word attachment displays anti-leak notice and returns to online resume on tap', (tester) async {
      const cand = RecruitingCandidateCard(
        uid: 'ge',
        name: '葛先生',
        platform: 'zhilian',
        attachment: CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: '葛先生_简历.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 420000,
          sha256: '5dbf20fb7f371111',
        ),
      );

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        child: MaterialApp(
          theme: appTheme(Brightness.light),
          localizationsDelegates: AppLocalizations.localizationsDelegates,
          supportedLocales: AppLocalizations.supportedLocales,
          home: Builder(
            builder: (ctx) => Scaffold(
              body: Center(
                child: FilledButton(
                  onPressed: () => Navigator.of(ctx).push(
                    MaterialPageRoute<void>(builder: (_) => const ResumeAttachmentViewerPage(candidate: cand)),
                  ),
                  child: const Text('OPEN_WORD'),
                ),
              ),
            ),
          ),
        ),
      ));

      await tester.tap(find.text('OPEN_WORD'));
      await settle(tester);

      expect(find.text('Word originals are not rendered natively on mobile'), findsOneWidget);
      expect(find.text('Back to online resume'), findsOneWidget);
      expect(find.byIcon(Icons.share), findsNothing);

      await tester.tap(find.text('Back to online resume'));
      await settle(tester);
      expect(find.text('OPEN_WORD'), findsOneWidget);
    });

    testWidgets('PDF viewer renders at 2.5x scale with BoxFit.fill, supports double-tap 100%<->200% zoom, and clamps step zoom at 300%', (tester) async {
      final tempDir = Directory.systemTemp.createTempSync('dsh_viewer_zoom_test_');
      addTearDown(() {
        if (tempDir.existsSync()) tempDir.deleteSync(recursive: true);
      });
      final cacheMgr = ResumeCacheManager(tempDirProvider: () async => tempDir);
      addTearDown(cacheMgr.dispose);
      final fakePdf = _FakePdfRenderer()..pageCount = 1;
      final api = _StreamingAttachmentApi();
      final recApi = RecruitingApi(api: api, cacheManager: cacheMgr);

      const cand = RecruitingCandidateCard(
        uid: 'lu_zoom',
        name: '陆冰冰',
        platform: 'liepin',
        attachment: CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: '陆冰冰_简历.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1800000,
          sha256: 'e4f91a8c2d079991',
        ),
      );

      await tester.pumpWidget(ProviderScope(
        retry: (_, _) => null,
        overrides: [
          resumeCacheManagerProvider.overrideWithValue(cacheMgr),
          pdfPageRendererProvider.overrideWithValue(fakePdf),
          recruitingApiProvider.overrideWithValue(recApi),
        ],
        child: MaterialApp(
          theme: appTheme(Brightness.light),
          localizationsDelegates: AppLocalizations.localizationsDelegates,
          supportedLocales: AppLocalizations.supportedLocales,
          home: const ResumeAttachmentViewerPage(candidate: cand),
        ),
      ));
      await settle(tester);

      // 1. HD scale 2.5 and edge-to-edge BoxFit.fill + double.infinity width.
      expect(fakePdf.seenScales, [2.5]);
      final renderedImg = tester.widget<Image>(find.byType(Image).first);
      expect(renderedImg.fit, BoxFit.fill);
      expect(renderedImg.width, double.infinity);
      expect(find.text('100%'), findsOneWidget);

      // 2. Double-tap zooms smoothly from 100% -> 200%, and second double-tap resets to 100%.
      final surfaceCenter = tester.getCenter(find.byKey(const Key('viewer_double_tap_surface')));
      await tester.tapAt(surfaceCenter);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tapAt(surfaceCenter);
      await tester.pumpAndSettle();
      expect(find.text('200%'), findsOneWidget);

      await tester.tapAt(surfaceCenter);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tapAt(surfaceCenter);
      await tester.pumpAndSettle();
      expect(find.text('100%'), findsOneWidget);

      // 3. Step zoom-in reaches 300% and clamps cleanly at 300%.
      for (var i = 0; i < 10; i++) {
        await tester.tap(find.byKey(const Key('viewer_zoom_in')));
        await tester.pump();
      }
      expect(find.text('300%'), findsOneWidget);

      await tester.pumpWidget(const SizedBox());
    });

    test('Item #193 A3: AttachmentReaderController enforces 5-page LRU cap and prevents handle leaks on rapid candidate switch races', () async {
      final tempDir = await Directory.systemTemp.createTemp('dsh_lru_race_');
      addTearDown(() async {
        if (await tempDir.exists()) await tempDir.delete(recursive: true);
      });
      final cacheMgr = ResumeCacheManager(tempDirProvider: () async => tempDir);
      addTearDown(cacheMgr.dispose);

      final api = _StreamingAttachmentApi();
      final recApi = RecruitingApi(api: api, cacheManager: cacheMgr);

      // 1. 12-page PDF: requesting 9 pages strictly caps resident LRU cache at <= 5 pages.
      final lruPdf = _FakePdfRenderer()..pageCount = 12;
      final ctrl = AttachmentReaderController(pdfRenderer: lruPdf, maxCachedPages: 5);
      final candA = RecruitingCandidateCard(
        uid: 'lru-a',
        name: '多页候选人A',
        platform: 'liepin',
        attachment: const CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          sha256: 'sha-lru-a',
        ),
      );
      await ctrl.loadCandidate(
        candidate: candA,
        api: recApi,
        actorSub: 'emp-1',
        computerId: 'comp-1',
        droppedErrorMessage: 'dropped',
        downloadFailedFallback: 'failed',
      );
      for (var p = 0; p < 9; p++) {
        ctrl.setCurrentPage(p + 1);
        await ctrl.requestPage(p);
        expect(ctrl.cachedPageCount, lessThanOrEqualTo(5));
      }
      expect(ctrl.cachedPageCount, 5);

      // 2. Rapid switch race: while candB's open() is still pending, user switches to candC ->
      // late open(candB) MUST immediately trigger compensating close(candB), leaving only candC open!
      final delayedOpenB = Completer<PdfDocumentInfo>();
      final opened = <String>[];
      final closed = <String>[];
      final racePdf = _RacePdfRenderer(
        onOpen: (path) {
          opened.add(path);
          if (opened.length == 1) return delayedOpenB.future;
          return Future.value(
            const PdfDocumentInfo(pageCount: 1, pages: [PdfPageSize(width: 595, height: 842)]),
          );
        },
        onClose: (path) async => closed.add(path),
      );
      final raceCtrl = AttachmentReaderController(pdfRenderer: racePdf);
      final candB = RecruitingCandidateCard(
        uid: 'race-b',
        name: '竞态B',
        platform: 'liepin',
        attachment: const CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: 'b.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 512,
          sha256: 'sha-race-b',
        ),
      );
      final candC = RecruitingCandidateCard(
        uid: 'race-c',
        name: '竞态C',
        platform: 'liepin',
        attachment: const CandidateAttachmentInfo(
          kind: 'original_attachment',
          verified: true,
          filename: 'c.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 512,
          sha256: 'sha-race-c',
        ),
      );

      final loadB = raceCtrl.loadCandidate(
        candidate: candB,
        api: recApi,
        actorSub: 'emp-1',
        computerId: 'comp-1',
        droppedErrorMessage: 'dropped',
        downloadFailedFallback: 'failed',
      );
      // Wait until candB reaches pdfRenderer.open()
      while (opened.isEmpty) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      final pathB = opened.first;

      // Immediately switch to candC before candB's open() completes!
      await raceCtrl.loadCandidate(
        candidate: candC,
        api: recApi,
        actorSub: 'emp-1',
        computerId: 'comp-1',
        droppedErrorMessage: 'dropped',
        downloadFailedFallback: 'failed',
      );
      final pathC = raceCtrl.openPdfPath!;
      expect(pathC, isNot(pathB));

      // Now candB's stale open() resolves -> MUST immediately close(pathB) and keep pathC active!
      delayedOpenB.complete(
        const PdfDocumentInfo(pageCount: 2, pages: [PdfPageSize(width: 595, height: 842), PdfPageSize(width: 595, height: 842)]),
      );
      await loadB;
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(closed, contains(pathB));
      expect(raceCtrl.openPdfPath, pathC);

      raceCtrl.dispose();
      ctrl.dispose();
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(closed, contains(pathC));
      expect(opened.length, closed.length);
    });
  });
}

class _RacePdfRenderer implements PdfPageRenderer {
  _RacePdfRenderer({required this.onOpen, required this.onClose});

  final Future<PdfDocumentInfo> Function(String path) onOpen;
  final Future<void> Function(String path) onClose;

  @override
  Future<PdfDocumentInfo> open(String path) => onOpen(path);

  @override
  Future<Uint8List> renderPage(String path, int pageIndex, {double scale = 2.0}) async => _kTinyPng;

  @override
  Future<void> close(String path) => onClose(path);
}
