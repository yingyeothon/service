import 'dart:async';

import 'package:yyt_console/app_cards.dart';
import 'package:yyt_console/app_home.dart';
import 'package:yyt_console/app_info.dart';
import 'package:yyt_console/app_install_state.dart';
import 'package:yyt_console/app_theme.dart';
import 'package:yyt_console/api/artifacts_api.dart';
import 'package:yyt_console/artifact_info.dart';
import 'package:yyt_console/artifact_version_group.dart';
import 'package:yyt_console/auth/auth_state.dart';
import 'package:yyt_console/catalog_platform.dart';
import 'package:yyt_console/check_if_need_to_update.dart';
import 'package:yyt_console/download_install_launch.dart';
import 'package:yyt_console/fetch_remote_apps.dart';
import 'package:yyt_console/find_installed_version.dart';
import 'package:yyt_console/install_progress_dialog.dart';
import 'package:yyt_console/ios_install_ledger.dart';
import 'package:yyt_console/listing/listing_section.dart';
import 'package:yyt_console/open_app_button.dart';
import 'package:yyt_console/projects/projects_api.dart';
import 'package:yyt_console/project_issues_button.dart';
import 'package:yyt_console/share/share_sheet.dart';
import 'package:flutter/material.dart';

class AppDetailView extends StatefulWidget {
  const AppDetailView({
    super.key,
    required this.app,
    required this.authState,
    this.platform,
  });

  final AppInfo app;
  final AuthState authState;

  /// Whose builds the version list shows; `null` = this device's.
  final CatalogPlatform? platform;

  @override
  State<AppDetailView> createState() => _AppDetailViewState();
}

class _AppDetailViewState extends State<AppDetailView>
    with WidgetsBindingObserver {
  List<ArtifactVersionGroup> _versionGroups = [];
  bool _loading = true;
  bool _installing = false;
  String? _deletingArtifactId;
  String? _error;
  Map<String, String?> _installedVersions = const <String, String?>{};
  Completer<void>? _installerReturnCompleter;
  final ValueNotifier<InstallProgress?> _progressNotifier =
      ValueNotifier<InstallProgress?>(null);

  /// The listing panel's client, built once from the active profile so a
  /// profile switch cannot redirect an in-flight write; a shared app has no
  /// panel and no client.
  ProjectsApi? _listingApi;

  ProjectsApi? _buildListingApi() {
    if (widget.app.shared || widget.app.home == null) return null;
    final p = widget.authState.activeProfile;
    return ProjectsApi(token: p?.apiKey ?? '', baseUrl: p?.server);
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _listingApi = _buildListingApi();
    final seedApplicationId = widget.app.applicationId;
    if (seedApplicationId.isNotEmpty) {
      _installedVersions = <String, String?>{
        seedApplicationId: widget.app.installedVersion,
      };
    }
    _loadArtifacts();
  }

  bool _leftForInstaller = false;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (_installerReturnCompleter == null) {
      return;
    }
    // `resumed` counts as "back from the installer" only after the app
    // actually went away; a spurious resume right after `OpenFilex.open`
    // would otherwise start the post-return grace before the installer shows.
    if (state != AppLifecycleState.resumed) {
      _leftForInstaller = true;
      return;
    }
    if (!_leftForInstaller) {
      return;
    }

    final completer = _installerReturnCompleter;
    if (completer == null || completer.isCompleted) {
      return;
    }

    completer.complete();
    _installerReturnCompleter = null;
  }

  Future<void> _loadArtifacts() async {
    setState(() {
      _loading = true;
      _error = null;
    });

    try {
      final token = widget.authState.token;
      if (token == null || token.isEmpty) {
        throw UnauthorizedException('로그인이 필요합니다.');
      }

      // A shared app is read through its listing: the artifact history is
      // the team's (404 to a viewer), so the builds the row carries — per
      // platform the newest and the newest installable one — are the whole
      // list, never only the newest overall (which may be another
      // platform's).
      final artifacts = widget.app.shared
          ? sharedAppArtifacts(widget.app, _platform)
          : await fetchAppArtifacts(
              appId: widget.app.id,
              token: token,
              platform: _platform,
            );
      final installedVersions = await _resolveInstalledVersions(artifacts);
      if (!mounted) {
        return;
      }

      setState(() {
        _versionGroups = groupArtifactsByVersion(artifacts);
        _installedVersions = installedVersions;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) {
        return;
      }
      setState(() {
        _loading = false;
        _error = e.toString();
      });
    }
  }

  CatalogPlatform get _platform => widget.platform ?? deviceCatalogPlatform();

  /// iOS: forgets this device's install requests of the app, so it reads as
  /// not installed again (the app was deleted, or the install never ran).
  Future<void> _clearLedger() async {
    final ids = [
      for (final e in _installedVersions.entries)
        if (e.value != null) e.key,
    ];
    for (final id in ids) {
      await IosInstallLedger.instance.remove(id);
    }
    if (!mounted) return;
    _showSnack('설치 기록을 지웠습니다.');
    await _loadArtifacts();
  }

  Future<void> _installArtifact(ArtifactInfo artifact) async {
    if (_installing) {
      return;
    }

    setState(() {
      _installing = true;
    });

    final cancellationController = InstallCancellationController();
    final closeDialog = showInstallProgressDialog(
      context: context,
      notifier: _progressNotifier,
      cancellationController: cancellationController,
    );

    try {
      final attempt = await installArtifact(
        artifactUrl: artifact.url,
        packageName: _packageNameForArtifact(artifact),
        targetVersion: artifact.comparableVersion,
        installedVersionBefore: _installedVersionForArtifact(artifact),
        beginInstallerReturnWatch: _beginInstallerReturnWatch,
        cancellationController: cancellationController,
        onProgress: _updateProgressDialog,
        artifact: artifact,
        topic: widget.app.topic,
      );

      if (!mounted) {
        return;
      }

      if (attempt.success || attempt.cancelledByUser) {
        _showSnack(attempt.message, isError: false);
        await _loadArtifacts();
        return;
      }

      if (!attempt.needsDowngradeFallback || attempt.downloadedPath == null) {
        _showSnack(attempt.message, isError: true);
        await _loadArtifacts();
        return;
      }

      final confirmed = await _confirmDowngradeFallback();
      if (!confirmed || !mounted) {
        return;
      }

      final reinstall = await reinstallAfterUninstall(
        downloadedPath: attempt.downloadedPath!,
        packageName: _packageNameForArtifact(artifact),
        targetVersion: artifact.comparableVersion,
        beginInstallerReturnWatch: _beginInstallerReturnWatch,
        cancellationController: cancellationController,
        onProgress: _updateProgressDialog,
      );
      if (!mounted) {
        return;
      }

      _showSnack(
        reinstall.message,
        isError: !reinstall.success && !reinstall.cancelledByUser,
      );
      await _loadArtifacts();
    } catch (e) {
      if (mounted) {
        _showSnack('설치 실패: $e', isError: true);
      }
    } finally {
      _installerReturnCompleter = null;
      closeDialog();
      if (mounted) {
        setState(() {
          _installing = false;
        });
      }
    }
  }

  Future<void> _deleteArtifact(ArtifactInfo artifact) async {
    if (_installing || _deletingArtifactId != null) {
      return;
    }

    final confirmed = await _confirmArtifactDelete(artifact);
    if (!confirmed || !mounted) {
      return;
    }

    setState(() {
      _deletingArtifactId = artifact.id;
    });

    try {
      final token = widget.authState.token;
      if (token == null || token.isEmpty) {
        throw UnauthorizedException('로그인이 필요합니다.');
      }

      await ArtifactsApi().deleteArtifact(
        appId: widget.app.id,
        artifactId: artifact.id,
        token: token,
      );
      if (!mounted) {
        return;
      }

      _showSnack('아티팩트를 삭제했습니다.');
      await _loadArtifacts();
    } catch (e) {
      if (!mounted) {
        return;
      }
      _showSnack('삭제 실패: $e', isError: true);
    } finally {
      if (mounted) {
        setState(() {
          _deletingArtifactId = null;
        });
      }
    }
  }

  void _updateProgressDialog(InstallProgress progress) {
    _progressNotifier.value = progress;
  }

  Future<void> _beginInstallerReturnWatch() {
    final completer = Completer<void>();
    _leftForInstaller = false;
    _installerReturnCompleter = completer;
    return completer.future;
  }

  Future<bool> _confirmDowngradeFallback() async {
    final result = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('다운그레이드 재설치 필요'),
        content: const Text('현재 버전이 더 높아 직접 설치가 실패했습니다.\n기존 앱을 삭제한 뒤 재설치할까요?'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('취소'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('삭제 후 재설치'),
          ),
        ],
      ),
    );

    return result ?? false;
  }

  Future<bool> _confirmArtifactDelete(ArtifactInfo artifact) async {
    final result = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('아티팩트 삭제'),
        content: Text('v${artifact.version} 아티팩트를 삭제할까요?\n삭제 후에는 목록에서 사라집니다.'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('취소'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('삭제'),
          ),
        ],
      ),
    );

    return result ?? false;
  }

  String _packageNameForArtifact(ArtifactInfo artifact) {
    return artifact.installId.isNotEmpty
        ? artifact.installId
        : widget.app.applicationId;
  }

  // Build variants (release vs `.debug`) install under distinct applicationIds,
  // so resolve the installed version per applicationId rather than assuming a
  // single package for the whole app.
  Future<Map<String, String?>> _resolveInstalledVersions(
    List<ArtifactInfo> artifacts,
  ) async {
    final applicationIds = <String>{};
    for (final artifact in artifacts) {
      final id = _packageNameForArtifact(artifact);
      if (id.isNotEmpty) {
        applicationIds.add(id);
      }
    }
    if (applicationIds.isEmpty && widget.app.applicationId.isNotEmpty) {
      applicationIds.add(widget.app.applicationId);
    }

    final entries = await Future.wait(
      applicationIds.map(
        (id) async => MapEntry(id, await findInstalledVersion(id)),
      ),
    );
    return <String, String?>{
      for (final entry in entries) entry.key: entry.value,
    };
  }

  String? _installedVersionForArtifact(ArtifactInfo artifact) {
    return _installedVersions[_packageNameForArtifact(artifact)];
  }

  // Install state for the summary card: prefer the latest artifact's own build
  // variant, but fall back to whichever variant is actually installed so an app
  // installed as `.debug` (or an older version) is not mislabelled as missing.
  String? _summaryInstalledVersion(ArtifactInfo? latestArtifact) {
    if (latestArtifact != null) {
      final preferred = _installedVersionForArtifact(latestArtifact);
      if (preferred != null) {
        return preferred;
      }
    }
    for (final version in _installedVersions.values) {
      if (version != null) {
        return version;
      }
    }
    return null;
  }

  Future<void> _openShareSheet(
    ProjectsApi api,
    AppHome home,
    String version,
  ) async {
    // The build-kind choice spans every platform (an Android phone may share
    // the iOS ad-hoc build), while the screen lists this device's platform
    // only: read all of them, falling back to what is on screen.
    var artifacts = _versionGroups.expand((g) => g.artifacts).toList();
    try {
      artifacts = await fetchAppArtifacts(
        appId: widget.app.id,
        token: api.token,
        baseUrl: api.baseUrl,
      );
    } catch (_) {}
    if (!mounted) return;
    return showAppShareSheet(
      context: context,
      api: api,
      appId: widget.app.id,
      // The app's name: its description is the team's own text, which a
      // token link does not publish (decision #1).
      title: widget.app.name,
      version: version,
      canCreate: home.team.canPublish,
      artifacts: artifacts,
      seatless: home.team.isSeatlessAdmin,
      onUnauthorized: () => widget.authState.invalidate(api.token),
    );
  }

  void _showSnack(String message, {bool isError = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message),
        backgroundColor: isError ? Colors.red : null,
      ),
    );
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _progressNotifier.dispose();
    _listingApi?.close();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(appHeroTitle(widget.app))),
      body: RefreshIndicator(onRefresh: _loadArtifacts, child: _buildBody()),
    );
  }

  Widget _buildBody() {
    if (_loading) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: const [
          SizedBox(height: 180),
          Center(child: CircularProgressIndicator()),
        ],
      );
    }

    if (_error != null) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.all(16),
        children: [
          const SizedBox(height: 100),
          _DetailStateCard(
            icon: Icons.error_outline_rounded,
            title: '릴리스 정보를 불러오지 못했습니다',
            body: _error!,
          ),
        ],
      );
    }

    // What this device installs decides "latest"; another platform's newer
    // build (the `all` filter) only stands in when nothing installs here.
    final latestArtifact =
        latestInstallableArtifact(
          _versionGroups.expand((group) => group.artifacts),
        ) ??
        (_versionGroups.isEmpty ? null : _versionGroups.first.topArtifact);
    final latestVersion =
        latestArtifact?.comparableVersion ?? widget.app.version;
    final heroInstalledVersion = _summaryInstalledVersion(latestArtifact);
    final state = resolveAppInstallState(latestVersion, heroInstalledVersion);
    final currentApp = AppInfo(
      id: widget.app.id,
      name: widget.app.name,
      package: widget.app.package,
      description: widget.app.description,
      latestArtifact: latestArtifact ?? widget.app.latestArtifact,
      installedVersion: heroInstalledVersion,
      needsUpdate: checkIfNeedToUpdate(latestVersion, heroInstalledVersion),
      home: widget.app.home,
      shared: widget.app.shared,
      topic: widget.app.topic,
      picture: widget.app.picture,
    );
    final home = widget.app.home;
    final ios = isIosDevice();
    final openScheme = ios && currentApp.latestArtifact.isIos
        ? currentApp.latestArtifact.urlScheme
        : '';
    final recorded = ios && heroInstalledVersion != null;
    final actions = <Widget>[
      if (openScheme.isNotEmpty) OpenAppButton(scheme: openScheme),
      if (recorded)
        TextButton(onPressed: _clearLedger, child: const Text('기록 지우기')),
      if (home != null)
        ProjectIssuesButton(authState: widget.authState, home: home),
      // The team's own app: its public link and new token links (decision
      // *Catalog share links* #7). A shared row has no team seat to ask with.
      if (_listingApi case final api? when home != null)
        TextButton.icon(
          onPressed: () => _openShareSheet(api, home, latestVersion),
          icon: const Icon(Icons.share_rounded, size: 18),
          label: const Text('공유'),
        ),
    ];

    return ListView(
      physics: const AlwaysScrollableScrollPhysics(
        parent: BouncingScrollPhysics(),
      ),
      padding: const EdgeInsets.fromLTRB(14, 8, 14, 24),
      children: [
        AppSummaryCard(
          app: currentApp,
          title: appHeroTitle(currentApp),
          state: state,
          installedVersion: heroInstalledVersion,
          // Straight to the app's project issues — the app *is* the project;
          // on iOS also open the app and forget its install requests.
          action: actions.isEmpty
              ? null
              : Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  alignment: WrapAlignment.end,
                  children: actions,
                ),
          extraChips: [
            if (widget.app.shared)
              const CatalogStateChip(label: '공유됨', color: CatalogPalette.ocean),
            CatalogStateChip(
              label: state == AppInstallState.latest ? '최신' : '최신 아님',
              color: state == AppInstallState.latest
                  ? CatalogPalette.ocean
                  : CatalogPalette.slate,
            ),
            CatalogValueChip(
              icon: Icons.download_done_rounded,
              value: latestVersion,
            ),
          ],
        ),
        const SizedBox(height: 12),
        if (latestArtifact == null)
          _DetailStateCard(
            icon: Icons.archive_outlined,
            title: noArtifactTitle(_platform),
            body: '새 빌드가 업로드되면 이 화면에 표시됩니다.',
          )
        else
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Text(
                        '버전',
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      const Spacer(),
                      Text(
                        '${_versionGroups.length}개',
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  ..._versionGroups.asMap().entries.map((entry) {
                    final index = entry.key;
                    final group = entry.value;
                    return Padding(
                      padding: EdgeInsets.only(
                        bottom: index == _versionGroups.length - 1 ? 0 : 10,
                      ),
                      child: ArtifactVersionGroupCard(
                        group: group,
                        latestVersion: latestVersion,
                        installedVersionForArtifact:
                            _installedVersionForArtifact,
                        busy: _installing || _deletingArtifactId != null,
                        onInstallArtifact: _installArtifact,
                        onDeleteArtifact: _deleteArtifact,
                        deletingArtifactId: _deletingArtifactId,
                      ),
                    );
                  }),
                ],
              ),
            ),
          ),
        // The team's own app carries its publish panel, after the builds it
        // publishes; a shared app is read through someone else's listing and
        // has none.
        if (_listingApi case final api? when home != null) ...[
          const SizedBox(height: 12),
          ListingSection(
            api: api,
            appId: widget.app.id,
            appName: widget.app.name,
            canWrite: home.team.canPublish,
            onUnauthorized: () => widget.authState.invalidate(api.token),
          ),
        ],
      ],
    );
  }
}

/// What a shared app's detail screen lists under [platform]: the row's
/// builds of [platform], or its one build from a console that sends none.
List<ArtifactInfo> sharedAppArtifacts(AppInfo app, CatalogPlatform platform) {
  final builds = [
    for (final b in app.builds)
      if (platform.matches(b.platform)) b,
  ];
  return builds.isNotEmpty ? builds : [app.latestArtifact];
}

/// The detail screen's empty state for [platform].
String noArtifactTitle(CatalogPlatform platform) =>
    platform == CatalogPlatform.all
    ? '사용 가능한 아티팩트가 없습니다'
    : '사용 가능한 ${platform.label} 아티팩트가 없습니다';

class _DetailStateCard extends StatelessWidget {
  const _DetailStateCard({
    required this.icon,
    required this.title,
    required this.body,
  });

  final IconData icon;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
      ),
      child: Column(
        children: [
          Container(
            width: 48,
            height: 48,
            decoration: BoxDecoration(
              color: CatalogPalette.sky,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Icon(icon, color: CatalogPalette.ocean),
          ),
          const SizedBox(height: 14),
          Text(title, style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          Text(body, textAlign: TextAlign.center),
        ],
      ),
    );
  }
}
