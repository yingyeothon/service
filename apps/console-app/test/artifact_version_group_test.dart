import 'package:flutter/foundation.dart';
import 'package:yyt_console/app_detail_view.dart';
import 'package:yyt_console/app_info.dart';
import 'package:yyt_console/artifact_info.dart';
import 'package:yyt_console/artifact_version_group.dart';
import 'package:yyt_console/catalog_platform.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('groups artifacts by version using latest upload as top artifact', () {
    final base = DateTime.parse('2026-05-05T12:00:00Z');
    final groups = groupArtifactsByVersion([
      ArtifactInfo(
        id: 'v1-second',
        url: 'https://example.com/app-release.apk',
        platform: 'android',
        size: 200,
        tags: {'version': '1.0.0', 'build_type': 'release'},
        createdAt: base.add(const Duration(minutes: 10)),
      ),
      ArtifactInfo(
        id: 'v2-first',
        url: 'https://example.com/app-debug.apk',
        platform: 'android',
        size: 100,
        tags: {'version': '2.0.0', 'build_type': 'debug'},
        createdAt: base.add(const Duration(minutes: 5)),
      ),
      ArtifactInfo(
        id: 'v1-first',
        url: 'https://example.com/app-debug.apk',
        platform: 'android',
        size: 100,
        tags: {'version': '1.0.0', 'build_type': 'debug'},
        createdAt: base,
      ),
    ]);

    expect(groups, hasLength(2));
    // Version groups are ordered by each group's latest artifact. 1.0.0's
    // newest upload (+10m) is more recent than 2.0.0's only upload (+5m),
    // so 1.0.0 sorts first.
    expect(groups.first.version, '1.0.0');
    expect(groups.first.topArtifact.id, 'v1-second');
    expect(groups.last.version, '2.0.0');
    expect(groups.last.topArtifact.id, 'v2-first');
    // Within a version, the most recent upload comes first.
    expect(groups.first.artifacts.map((artifact) => artifact.id), [
      'v1-second',
      'v1-first',
    ]);
  });

  test('detects APK as installable and AAB as metadata-only', () {
    final apk = ArtifactInfo(
      id: 'apk',
      url: 'https://example.com/app-release.apk',
      platform: 'android',
      size: 100,
      tags: {'version': '1.0.0', 'build_type': 'release'},
      createdAt: DateTime.parse('2026-05-05T12:00:00Z'),
    );
    final aab = ArtifactInfo(
      id: 'aab',
      url: 'https://example.com/app-release.aab',
      platform: 'android',
      size: 100,
      tags: {'version': '1.0.0', 'build_type': 'appbundle'},
      createdAt: DateTime.parse('2026-05-05T12:01:00Z'),
    );

    expect(apk.packageType, 'apk');
    expect(apk.isInstallableAndroidApk, isTrue);
    expect(aab.packageType, 'aab');
    expect(aab.isInstallableAndroidApk, isFalse);
  });

  group('representativeArtifact and a shared app\'s builds', () {
    final at = DateTime.utc(2026, 12, 9);
    ArtifactInfo build(
      String id,
      String platform,
      String file,
      int minute, {
      Map<String, String> tags = const {},
      bool adHoc = false,
    }) => ArtifactInfo(
      id: id,
      url: 'https://cdn.example/$id/$file',
      platform: platform,
      size: 1,
      tags: {'version': '1.0.34', ...tags},
      createdAt: at.add(Duration(minutes: minute)),
      ios: adHoc
          ? const IosInstallLinks(
              manifestUrl: 'https://cdn.example/m.plist',
              installUrl: 'itms-services://?action=download-manifest',
            )
          : null,
    );
    final apk = build('apk', 'android', 'app-release.apk', 1);
    final aab = build('aab', 'android', 'app.aab', 3);
    final adHoc = build('adhoc', 'ios', 'app.ipa', 2, adHoc: true);
    final store = build('store', 'ios', 'app.ipa', 4);

    tearDown(() => debugDefaultTargetPlatformOverride = null);

    test('Android: the APK under all and android, whatever is newer', () {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      final builds = [store, aab, adHoc, apk];
      expect(representativeArtifact(builds, CatalogPlatform.all), apk);
      expect(representativeArtifact(builds, CatalogPlatform.android), apk);
      // Another platform's filter: nothing installs, the newest stands in.
      expect(representativeArtifact(builds, CatalogPlatform.ios), store);
      expect(representativeArtifact(const [], CatalogPlatform.all), isNull);
    });

    test('Android: a release APK over a newer debug one', () {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      final debug = build(
        'debug',
        'android',
        'app-debug.apk',
        5,
        tags: {'build_type': 'debug'},
      );
      expect(representativeArtifact([debug, apk], CatalogPlatform.all), apk);
      expect(representativeArtifact([debug], CatalogPlatform.all), debug);
    });

    test('iOS: the ad-hoc build, not a newer App Store one', () {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      final builds = [store, aab, adHoc, apk];
      expect(representativeArtifact(builds, CatalogPlatform.ios), adHoc);
      expect(representativeArtifact(builds, CatalogPlatform.all), adHoc);
    });

    test('a shared app lists every build of the filter, the APK installable '
        'on Android under all', () {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      AppInfo shared(List<ArtifactInfo> builds) => AppInfo(
        id: 'ca_s',
        name: 'soty',
        package: 'com.example.soty',
        description: '',
        latestArtifact: adHoc,
        installedVersion: null,
        needsUpdate: false,
        shared: true,
        builds: builds,
      );
      final all = sharedAppArtifacts(shared([adHoc, apk]), CatalogPlatform.all);
      expect(all, [adHoc, apk]);
      final groups = groupArtifactsByVersion(all);
      final latest = latestInstallableArtifact(
        groups.expand((g) => g.artifacts),
      );
      expect(latest, apk);
      expect(canInstallArtifact(apk, latest!.comparableVersion), isTrue);
      expect(canInstallArtifact(adHoc, latest.comparableVersion), isFalse);
      expect(
        sharedAppArtifacts(shared([adHoc, apk]), CatalogPlatform.android),
        [apk],
      );
      // An older console sent no builds: the one build it named.
      expect(sharedAppArtifacts(shared(const []), CatalogPlatform.all), [
        adHoc,
      ]);
    });
  });
}
