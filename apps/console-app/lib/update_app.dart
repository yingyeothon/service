import 'dart:async';

import 'package:yyt_console/app_info.dart';
import 'package:yyt_console/app_install_state.dart';
import 'package:yyt_console/app_list_view.dart';
import 'package:yyt_console/app_theme.dart';
import 'package:yyt_console/auth/auth_state.dart';
import 'package:yyt_console/catalog_platform.dart';
import 'package:yyt_console/catalog_platform_selector.dart';
import 'package:yyt_console/fetch_remote_apps.dart';
import 'package:yyt_console/filter_apps.dart';
import 'package:yyt_console/find_installed_version.dart';
import 'package:yyt_console/load_app_info.dart';
import 'package:yyt_console/profile_menu.dart';
import 'package:yyt_console/self_update_state.dart';
import 'package:yyt_console/state_card.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

class UpdaterApp extends StatefulWidget {
  const UpdaterApp({
    super.key,
    required this.authState,
    this.client,
    this.onFirstLoadDone,
    this.onAppsLoaded,
    this.reload,
    this.platform,
  });

  final AuthState authState;

  /// Shared with the update check (HomeShell); `null` = one client per load.
  final http.Client? client;

  /// Called once, when the first list load has ended — loaded or failed.
  final VoidCallback? onFirstLoadDone;

  /// Called after every successful load with the list, its install state
  /// and the platform filter it was loaded with.
  final void Function(List<AppInfo> apps, CatalogPlatform platform)?
  onAppsLoaded;

  /// Reloads the list when it notifies (an update notice arrived).
  final Listenable? reload;

  /// The platform filter, shared with the browse tab (HomeShell); `null` =
  /// a filter of this list's own, starting at this device's platform.
  final ValueNotifier<CatalogPlatform>? platform;

  @override
  State<UpdaterApp> createState() => _UpdaterAppState();
}

class _UpdaterAppState extends State<UpdaterApp> {
  List<AppInfo>? apps;

  /// The filter [apps] was loaded with; the detail screen reads under it,
  /// not under a filter switched since whose reload has not landed.
  CatalogPlatform? _appsPlatform;
  String? errorMessage;
  final TextEditingController _searchController = TextEditingController();
  Timer? _debounceTimer;
  String _searchQuery = '';
  bool _refreshing = false;

  late final ValueNotifier<CatalogPlatform> _platform =
      widget.platform ?? ValueNotifier(deviceCatalogPlatform());

  /// Bumped per load: a slower load of an earlier filter must not overwrite
  /// the newer one's list.
  int _loadSeq = 0;

  /// The list reloads on refresh, pull-to-refresh and after every install;
  /// only the first load is reported.
  bool _firstLoadReported = false;

  @override
  void initState() {
    super.initState();
    checkUpdates();
    _checkPendingSelfUpdate();
    _searchController.addListener(_onSearchChanged);
    widget.reload?.addListener(checkUpdates);
    _platform.addListener(checkUpdates);
  }

  @override
  void dispose() {
    widget.reload?.removeListener(checkUpdates);
    _platform.removeListener(checkUpdates);
    if (widget.platform == null) _platform.dispose();
    _debounceTimer?.cancel();
    _searchController.removeListener(_onSearchChanged);
    _searchController.dispose();
    super.dispose();
  }

  void _onSearchChanged() {
    _debounceTimer?.cancel();
    _debounceTimer = Timer(const Duration(milliseconds: 180), () {
      if (!mounted) {
        return;
      }
      setState(() {
        _searchQuery = _searchController.text.trim().toLowerCase();
      });
    });
  }

  Future<void> checkUpdates() async {
    if (mounted) {
      setState(() {
        _refreshing = true;
      });
    }

    final token = widget.authState.token;
    final client = widget.client;
    final onFirstLoadDone = widget.onFirstLoadDone;
    final onAppsLoaded = widget.onAppsLoaded;
    final platform = _platform.value;
    final seq = ++_loadSeq;
    try {
      final infos = await loadAppInfo(
        ({String? token}) =>
            fetchRemoteApps(token: token, client: client, platform: platform),
        findInstalledVersion,
        token: token,
      );
      if (!mounted || seq != _loadSeq) {
        return;
      }
      setState(() {
        apps = infos;
        _appsPlatform = platform;
        errorMessage = null;
      });
      onAppsLoaded?.call(infos, platform);
    } on UnauthorizedException {
      // Keyed by the token this load used: the user may have switched
      // profiles meanwhile, and the revoked one is what must go.
      if (mounted) await widget.authState.invalidate(token);
      return;
    } catch (e) {
      if (!mounted || seq != _loadSeq) {
        return;
      }
      setState(() {
        apps = null;
        errorMessage =
            '앱 목록을 불러오지 못했습니다.\n네트워크를 확인하거나 나중에 다시 시도해주세요.\n\n오류: $e';
      });
    } finally {
      if (mounted && seq == _loadSeq) {
        setState(() {
          _refreshing = false;
        });
      }
      if (!_firstLoadReported) {
        _firstLoadReported = true;
        onFirstLoadDone?.call();
      }
    }
  }

  Future<void> _checkPendingSelfUpdate() async {
    try {
      final result = await consumePendingSelfUpdate();
      if (!mounted || result == null) {
        return;
      }

      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) {
          return;
        }
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('installer 업데이트 완료 (${result.installedVersion})'),
          ),
        );
      });
    } catch (_) {
      // Ignore self-update confirmation failures and continue normal startup.
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 64,
        title: const _CatalogWordmark(),
        actions: [
          IconButton(
            tooltip: '새로고침',
            icon: _refreshing
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.refresh_rounded),
            onPressed: _refreshing ? null : checkUpdates,
          ),
          ProfileMenuButton(authState: widget.authState),
          const SizedBox(width: 4),
        ],
      ),
      body: _buildBody(),
    );
  }

  Widget _buildBody() {
    if (apps == null && errorMessage == null) {
      return const Center(child: CircularProgressIndicator());
    }

    if (errorMessage != null) {
      return RefreshIndicator(
        onRefresh: checkUpdates,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(20),
          children: [
            CatalogPlatformSelector(platform: _platform),
            const SizedBox(height: 80),
            CatalogStateCard(
              icon: Icons.cloud_off_rounded,
              title: '앱 목록을 불러오지 못했습니다',
              body: errorMessage!,
              actionLabel: '다시 시도',
              onPressed: checkUpdates,
            ),
          ],
        ),
      );
    }

    if (apps == null) {
      return const Center(
        child: Text('앱 목록을 가져오는 중입니다.', textAlign: TextAlign.center),
      );
    }

    if (apps!.isEmpty) {
      return RefreshIndicator(
        onRefresh: checkUpdates,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(20),
          children: [
            CatalogPlatformSelector(platform: _platform),
            const SizedBox(height: 80),
            CatalogStateCard(
              icon: Icons.check_circle_outline_rounded,
              title: noAppsTitle(_platform.value),
              body: '새 앱이 게시되면 이 화면에 표시됩니다.',
              actionLabel: '새로고침',
              onPressed: checkUpdates,
            ),
          ],
        ),
      );
    }

    final states = {
      for (final app in apps!)
        app.package: resolveAppInstallState(app.version, app.installedVersion),
    };
    final filteredApps = _filterApps(apps!);
    final updateCount = states.values
        .where((state) => state == AppInstallState.old)
        .length;
    final installedCount = states.values
        .where((state) => state != AppInstallState.notInstalled)
        .length;

    return RefreshIndicator(
      onRefresh: checkUpdates,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(
          parent: BouncingScrollPhysics(),
        ),
        padding: const EdgeInsets.fromLTRB(14, 8, 14, 24),
        children: [
          CatalogPlatformSelector(platform: _platform),
          const SizedBox(height: 10),
          _SummaryStrip(
            totalApps: apps!.length,
            updateCount: updateCount,
            installedCount: installedCount,
          ),
          const SizedBox(height: 10),
          TextField(
            controller: _searchController,
            decoration: InputDecoration(
              prefixIcon: const Icon(Icons.search_rounded),
              hintText: '앱 이름, 버전, 메모 검색',
              suffixIcon: _searchQuery.isEmpty
                  ? null
                  : IconButton(
                      onPressed: _searchController.clear,
                      icon: const Icon(Icons.close_rounded),
                    ),
            ),
          ),
          const SizedBox(height: 10),
          Text(
            _searchQuery.isEmpty
                ? '전체 ${apps!.length}개'
                : '검색 ${filteredApps.length}개',
            style: Theme.of(context).textTheme.bodyMedium?.copyWith(
              color: CatalogPalette.ink,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 10),
          if (filteredApps.isEmpty)
            const CatalogStateCard(
              icon: Icons.search_off_rounded,
              title: '검색 결과가 없습니다',
              body: '다른 이름이나 버전, 메모로 다시 검색해보세요.',
              compact: true,
            )
          else
            AppListView(
              apps: filteredApps,
              authState: widget.authState,
              onAppsChanged: checkUpdates,
              platform: _appsPlatform ?? _platform.value,
            ),
        ],
      ),
    );
  }

  List<AppInfo> _filterApps(List<AppInfo> source) =>
      filterAppsByQuery(source, _searchQuery);
}

class _CatalogWordmark extends StatelessWidget {
  const _CatalogWordmark();

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        ClipRRect(
          borderRadius: BorderRadius.circular(10),
          child: Image.asset('assets/icon.png', width: 34, height: 34),
        ),
        const SizedBox(width: 10),
        Text('잉여톤 · 앱', style: Theme.of(context).textTheme.titleMedium),
      ],
    );
  }
}

class _SummaryStrip extends StatelessWidget {
  const _SummaryStrip({
    required this.totalApps,
    required this.updateCount,
    required this.installedCount,
  });

  final int totalApps;
  final int updateCount;
  final int installedCount;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: const Color(0xFFDCE4EF)),
      ),
      child: Row(
        children: [
          Expanded(
            child: _MetricTile(label: '전체 앱', value: '$totalApps'),
          ),
          Expanded(
            child: _MetricTile(label: '업데이트 필요', value: '$updateCount'),
          ),
          Expanded(
            child: _MetricTile(label: '설치됨', value: '$installedCount'),
          ),
        ],
      ),
    );
  }
}

class _MetricTile extends StatelessWidget {
  const _MetricTile({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            value,
            style: Theme.of(
              context,
            ).textTheme.titleLarge?.copyWith(fontSize: 20, height: 1.1),
          ),
          const SizedBox(height: 2),
          Text(
            label,
            style: Theme.of(
              context,
            ).textTheme.bodySmall?.copyWith(color: CatalogPalette.slate),
          ),
        ],
      ),
    );
  }
}
