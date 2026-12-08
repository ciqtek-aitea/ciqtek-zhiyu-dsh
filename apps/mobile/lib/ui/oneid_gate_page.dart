import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import 'theme.dart';

/// Top-level authentication gate: blocks access to [child] until CIQTEK OneID login succeeds.
/// Passes straight through when `AUTH_BASE_URL` is unset (`OneIdAuthStatus.disabled`).
class OneIdAuthGate extends ConsumerStatefulWidget {
  const OneIdAuthGate({super.key, required this.child});

  final Widget child;

  @override
  ConsumerState<OneIdAuthGate> createState() => _OneIdAuthGateState();
}

class _OneIdAuthGateState extends ConsumerState<OneIdAuthGate> {
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onResume: () => ref.read(oneIdAuthProvider.notifier).onAppResumed(),
    );
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final auth = ref.watch(oneIdAuthProvider);
    if (auth.isGateOpen) return widget.child;
    return OneIdLoginPage(auth: auth);
  }
}

/// Minimal native CIQTEK OneID login gate screen matching DSH Bots' visual language.
class OneIdLoginPage extends ConsumerWidget {
  const OneIdLoginPage({super.key, required this.auth});

  final OneIdAuthState auth;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final notifier = ref.read(oneIdAuthProvider.notifier);

    return Scaffold(
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 400),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Center(
                    child: Container(
                      width: 68,
                      height: 68,
                      decoration: BoxDecoration(
                        color: cs.primaryContainer,
                        borderRadius: BorderRadius.circular(20),
                      ),
                      child: Icon(Icons.verified_user_rounded, size: 36, color: cs.onPrimaryContainer),
                    ),
                  ),
                  const SizedBox(height: 20),
                  Text('DSH Bots', textAlign: TextAlign.center, style: tt.headlineMedium?.copyWith(fontWeight: FontWeight.w700)),
                  const SizedBox(height: 6),
                  Text(
                    '国仪量子 OneID 统一身份认证',
                    textAlign: TextAlign.center,
                    style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
                  ),
                  const SizedBox(height: 28),
                  if (auth.status == OneIdAuthStatus.checking) ...[
                    const Center(child: CircularProgressIndicator()),
                    const SizedBox(height: 16),
                    Text(
                      '正在验证国仪 OneID 登录状态…',
                      textAlign: TextAlign.center,
                      style: tt.bodyMedium?.copyWith(color: cs.onSurfaceVariant),
                    ),
                  ] else if (auth.status == OneIdAuthStatus.awaitingBrowser) ...[
                    Card(
                      child: Padding(
                        padding: const EdgeInsets.all(18),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Row(
                              children: [
                                if (auth.busy)
                                  const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                                else
                                  Icon(Icons.open_in_browser_rounded, color: cs.primary),
                                const SizedBox(width: 10),
                                Expanded(
                                  child: Text('请在系统浏览器完成 OneID 登录', style: tt.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
                                ),
                              ],
                            ),
                            const SizedBox(height: 8),
                            Text(
                              '完成钉钉/OneID 授权后将自动返回 DSH Bots；如未自动跳转，可手动切回并点击下方按钮。',
                              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                            ),
                            if (auth.message.isNotEmpty) ...[
                              const SizedBox(height: 10),
                              Text(auth.message, style: tt.bodySmall?.copyWith(color: cs.error)),
                            ],
                            const SizedBox(height: 16),
                            FilledButton(
                              onPressed: auth.busy ? null : () => unawaited(notifier.checkPendingLogin()),
                              child: const Text('我已完成登录'),
                            ),
                            const SizedBox(height: 8),
                            OutlinedButton(
                              onPressed: auth.busy ? null : () => unawaited(notifier.reopenPendingBrowser()),
                              child: const Text('重新打开登录页'),
                            ),
                            TextButton(
                              onPressed: auth.busy ? null : notifier.cancelPending,
                              child: const Text('取消'),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ] else ...[
                    if (auth.message.isNotEmpty) ...[
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: cs.errorContainer.withValues(alpha: 0.7),
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Icon(Icons.error_outline_rounded, size: 20, color: cs.onErrorContainer),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(auth.message, style: tt.bodySmall?.copyWith(color: cs.onErrorContainer)),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 16),
                    ],
                    FilledButton.icon(
                      onPressed: auth.busy ? null : () => unawaited(notifier.loginInteractive()),
                      icon: auth.busy
                          ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Icon(Icons.login_rounded),
                      label: const Padding(
                        padding: EdgeInsets.symmetric(vertical: 12),
                        child: Text('使用国仪 OneID（钉钉）登录'),
                      ),
                    ),
                    if (auth.status == OneIdAuthStatus.error) ...[
                      const SizedBox(height: 8),
                      TextButton(
                        onPressed: auth.busy ? null : () => unawaited(notifier.retryBootstrap()),
                        child: const Text('重新检查当前登录态'),
                      ),
                    ],
                  ],
                  const SizedBox(height: 24),
                  Text(
                    '仅限国仪量子在职员工使用 · 已配对电脑仅保存在本机',
                    textAlign: TextAlign.center,
                    style: tt.bodySmall?.copyWith(color: cs.outline),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Account card shown in MoreTab (and WelcomePage) when OneID login gate is active.
class OneIdAccountSection extends ConsumerWidget {
  const OneIdAccountSection({super.key});

  Future<void> _confirmLogout(BuildContext context, WidgetRef ref, {required bool global}) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(global ? '全局退出国仪 OneID' : '退出当前登录'),
        content: Text(
          global
              ? '将退出本机登录并注销国仪 OneID 全局会话，下次需要重新认证。已配对的电脑不会被删除。'
              : '将清除本机的 OneID 登录态，下次打开需重新登录。已配对的电脑不会被删除。',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(global ? '全局退出' : '退出登录')),
        ],
      ),
    );
    if (confirmed == true) {
      await ref.read(oneIdAuthProvider.notifier).logout(global: global);
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final auth = ref.watch(oneIdAuthProvider);
    final user = auth.user;
    if (auth.status != OneIdAuthStatus.authenticated || user == null) return const SizedBox.shrink();
    final cs = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const GroupHeader('国仪 OneID 账号'),
        Group(children: [
          ListTile(
            leading: Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(color: cs.primaryContainer, borderRadius: BorderRadius.circular(10)),
              child: Icon(Icons.person_rounded, size: 20, color: cs.onPrimaryContainer),
            ),
            title: Text(user.name, style: const TextStyle(fontWeight: FontWeight.w600)),
            subtitle: Text('OneID · ${user.sub}', maxLines: 1, overflow: TextOverflow.ellipsis),
          ),
          ListTile(
            leading: Icon(Icons.logout_rounded, color: cs.onSurfaceVariant),
            title: const Text('退出登录（仅本机）'),
            enabled: !auth.busy,
            onTap: () => unawaited(_confirmLogout(context, ref, global: false)),
          ),
          ListTile(
            leading: Icon(Icons.public_off_rounded, color: cs.error),
            title: Text('全局退出（含 OneID）', style: TextStyle(color: cs.error)),
            enabled: !auth.busy,
            onTap: () => unawaited(_confirmLogout(context, ref, global: true)),
          ),
        ]),
        const SizedBox(height: 16),
      ],
    );
  }
}
