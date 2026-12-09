import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:yyt_console/auth/auth_config.dart';
import 'package:yyt_console/catalog_platform.dart';
import 'package:yyt_console/fetch_remote_apps.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

http.Response _json(Object body, [int status = 200]) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json'},
);

Map<String, Object?> _artifact(
  String id,
  String version,
  int createdAt, {
  String? applicationId,
}) => {
  'id': id,
  'url': 'https://cdn.example/$id.apk',
  'platform': 'android',
  'size': 1,
  'tags': {'version': version, 'application_id': applicationId ?? 'p.$id'},
  'createdAt': createdAt,
};

Map<String, Object?> _app(
  String id,
  String teamId, {
  Map<String, Object?>? latest,
  List<String> applicationIds = const [],
}) => {
  'id': id,
  'name': id,
  'path': 'p.$id',
  'teamId': teamId,
  'teamName': teamId,
  'projectId': 'prj_$id',
  'projectName': id,
  'latestArtifact': latest,
  'applicationIds': applicationIds,
};

void main() {
  setUp(() => AuthConfig.setServerUrl('console-dev.yyt.life'));
  tearDown(AuthConfig.clearServerUrl);

  test('one request: the summary list and the caller\'s seats', () async {
    final seen = <Uri>[];
    final client = MockClient((req) async {
      seen.add(req.url);
      expect(req.headers['Authorization'], 'Bearer tok');
      expect(req.url.path, '/catalog/apps');
      expect(req.url.queryParameters, {
        'artifacts': 'summary',
        'platform': 'android',
      });
      return _json({
        'apps': [
          _app(
              'one',
              'team_a',
              latest: _artifact(
                'art_1',
                '1.0.0',
                1700000000,
                applicationId: 'p.one',
              ),
              applicationIds: ['p.one', 'p.one.debug'],
            )
            ..['icon'] = {
              'url': 'https://cdn.example/icons/one.png',
              'width': 512,
              'height': 512,
            },
          _app(
            'two',
            'team_b',
            latest: _artifact('art_2', '2.0.0', 1700000100),
          ),
          // A team the seats do not name keeps AppHome's default.
          _app(
            'three',
            'team_z',
            latest: _artifact('art_3', '3.0.0', 1699999999),
          ),
          _app('bare', 'team_a'), // no Android build: not listed
        ],
        'teams': [
          {'id': 'team_a', 'name': 'a', 'role': 'owner'},
          {'id': 'team_b', 'name': 'b', 'role': 'owner'},
        ],
      });
    });
    final apps = await fetchRemoteApps(token: 'tok', client: client);
    expect(seen, hasLength(1));
    // Newest artifact first.
    expect(apps.map((a) => a.id), ['two', 'one', 'three']);
    final byId = {for (final a in apps) a.id: a};
    expect(byId['one']!.version, '1.0.0');
    expect(byId['one']!.installCheckApplicationIds, ['p.one', 'p.one.debug']);
    // The avatar's picture rides along; an app without one keeps its letters.
    expect(byId['one']!.picture?.url, 'https://cdn.example/icons/one.png');
    expect(byId['two']!.picture, isNull);
    expect(byId['one']!.latestArtifact.createdAt.isUtc, isTrue);
    expect(byId['one']!.home!.project.name, 'one');
    expect(byId['one']!.home!.team.role, 'owner');
    expect(byId['two']!.home!.team.role, 'owner');
    expect(byId['three']!.home!.team.role, 'member');
  });

  test(
    'a listing that names the caller is shared, with no project home',
    () async {
      final client = MockClient(
        (req) async => _json({
          'apps': [
            {
              ..._app('mine', 'team_a', latest: _artifact('a1', '1.0.0', 10)),
              'access': 'team',
            },
            {
              'id': 'ca_shared',
              'name': 'shared',
              'path': 'p.shared',
              'description': 'A summary.',
              'teamId': 'team_x',
              'teamName': 'x',
              'projectId': null,
              'projectName': null,
              'createdBy': null,
              'access': 'listing',
              'listing': {
                'title': 'Shared Game',
                'summary': 'A summary.',
                'tags': ['rpg'],
                'audience': 'members',
              },
              'latestArtifact': _artifact('s1', '2.0.0', 20),
              'applicationIds': ['p.s1'],
            },
          ],
          'teams': [
            {'id': 'team_a', 'name': 'a', 'role': 'owner'},
          ],
        }),
      );
      final apps = await fetchRemoteApps(token: 'tok', client: client);
      final byId = {for (final a in apps) a.id: a};
      expect(byId['mine']!.shared, isFalse);
      expect(byId['mine']!.home, isNotNull);
      final shared = byId['ca_shared']!;
      expect(shared.shared, isTrue);
      expect(shared.home, isNull);
      expect(shared.name, 'Shared Game');
      expect(shared.description, 'A summary.');
      expect(shared.installCheckApplicationIds, ['p.s1']);
    },
  );

  test('the browse list maps listings to installable apps', () async {
    Uri? seen;
    final client = MockClient((req) async {
      seen = req.url;
      expect(req.headers['Authorization'], 'Bearer tok');
      return _json({
        'listings': [
          {
            'appId': 'ca_1',
            'appName': 'game',
            'teamName': 'a',
            'title': 'My Game',
            'image': {
              'url': 'https://cdn.example/images/ca_1.png',
              'width': 1024,
              'height': 500,
            },
            'summary': 'Fun.',
            'tags': ['rpg'],
            'audience': 'public',
            'publishedAt': 30,
            'updatedAt': 30,
            // The newest build overall is iOS; the Android entry is what installs.
            'artifacts': [
              {..._artifact('i1', '1.5.0', 30), 'platform': 'ios'},
              _artifact('g1', '1.4.2', 25, applicationId: 'p.game'),
            ],
            'latestArtifact': {
              ..._artifact('i1', '1.5.0', 30),
              'platform': 'ios',
            },
            'applicationIds': ['p.game', 'p.game.debug'],
          },
          {
            // No application id anywhere: the package falls back to the name.
            'appId': 'ca_2',
            'appName': 'bare',
            'teamName': 'b',
            'title': 'Bare',
            'summary': null,
            'tags': [],
            'audience': 'members',
            'publishedAt': 20,
            'updatedAt': 20,
            'artifacts': [
              {
                'id': 'b1',
                'url': 'https://cdn.example/b1.apk',
                'platform': 'android',
                'tags': {'version': '0.1'},
                'createdAt': 5,
              },
            ],
            'latestArtifact': {
              'id': 'b1',
              'url': 'https://cdn.example/b1.apk',
              'platform': 'android',
              'tags': {'version': '0.1'},
              'createdAt': 5,
            },
            'applicationIds': [],
          },
          {
            // No Android build: not installable here.
            'appId': 'ca_3',
            'appName': 'ios-only',
            'teamName': 'c',
            'title': 'iOS only',
            'summary': null,
            'tags': [],
            'audience': 'public',
            'publishedAt': 10,
            'updatedAt': 10,
            'artifacts': [],
            'latestArtifact': null,
            'applicationIds': [],
          },
        ],
      });
    });
    final apps = await fetchPublicListings(token: 'tok', client: client);
    expect(seen!.path, '/catalog/listings');
    expect(seen!.queryParameters, {'platform': 'android'});
    expect(apps.map((a) => a.id), ['ca_1', 'ca_2']);
    expect(apps.first.name, 'My Game');
    expect(apps.first.version, '1.4.2');
    expect(apps.first.description, 'Fun.');
    expect(apps.first.shared, isTrue);
    expect(apps.first.home, isNull);
    expect(apps.first.picture?.url, 'https://cdn.example/images/ca_1.png');
    expect(apps.first.installCheckApplicationIds, ['p.game', 'p.game.debug']);
    expect(apps.last.package, 'bare');
    expect(apps.last.description, '');
    await expectLater(
      fetchPublicListings(token: '', client: client),
      throwsA(isA<UnauthorizedException>()),
    );
  });

  test(
    'an older console without `teams` is listed per team, as 1.5.3 did',
    () async {
      final paths = <String>[];
      final client = MockClient((req) async {
        paths.add(req.url.path);
        if (req.url.path != '/catalog/apps' && req.url.path != '/teams') {
          expect(req.url.queryParameters, {
            'artifacts': 'summary',
            'platform': 'android',
          });
        }
        switch (req.url.path) {
          case '/catalog/apps':
            // The query is ignored: no summary, no seats.
            return _json({
              'apps': [
                {
                  'id': 'one',
                  'name': 'one',
                  'path': 'p.one',
                  'teamId': 'team_a',
                },
              ],
            });
          case '/teams':
            return _json({
              'teams': [
                {'id': 'team_a', 'name': 'a', 'role': 'owner'},
                {'id': 'team_b', 'name': 'b', 'role': 'member'},
                {'id': 'team_p', 'name': 'p', 'role': 'pending'},
                {'id': 'team_x', 'name': 'x', 'role': 'member'},
              ],
            });
          case '/teams/team_a/catalog/apps':
            return _json({
              'apps': [
                _app('one', 'team_a', latest: _artifact('a1', '1.0.0', 10)),
              ],
            });
          case '/teams/team_b/catalog/apps':
            return _json({
              'apps': [
                // Listed under two teams: the first one wins.
                _app('one', 'team_a', latest: _artifact('a1', '1.0.0', 10)),
                _app('two', 'team_b', latest: _artifact('a2', '2.0.0', 20)),
              ],
            });
          case '/teams/team_x/catalog/apps':
            return http.Response('', 403); // hides this team only
        }
        fail('unexpected ${req.url.path}');
      });
      final apps = await fetchRemoteApps(token: 'tok', client: client);
      expect(paths.first, '/catalog/apps');
      expect(paths, isNot(contains('/teams/team_p/catalog/apps')));
      expect(apps.map((a) => [a.id, a.home!.team.role]), [
        ['two', 'member'],
        ['one', 'owner'],
      ]);
    },
  );

  test('pending accounts, expired tokens and failures are reported', () async {
    Future<void> expectError(int status, Matcher matcher) => expectLater(
      fetchRemoteApps(
        token: 'tok',
        client: MockClient((_) async => http.Response('', status)),
      ),
      throwsA(matcher),
    );
    await expectError(403, predicate((e) => e.toString().contains('승인되지 않은')));
    await expectError(401, isA<UnauthorizedException>());
    await expectError(503, predicate((e) => e.toString().contains('503')));
  });

  test('a request that never answers times out', () async {
    final never = Completer<http.Response>();
    await expectLater(
      fetchRemoteApps(
        token: 'tok',
        client: MockClient((_) => never.future),
        timeout: const Duration(milliseconds: 10),
      ),
      throwsA(isA<TimeoutException>()),
    );
  });

  test('requests stay on the server captured with the token', () async {
    final hosts = <String>[];
    final client = MockClient((req) async {
      hosts.add(req.url.host);
      // An older console, so the fallback's requests are covered too.
      return req.url.path == '/teams'
          ? _json({
              'teams': [
                {'id': 'team_a', 'name': 'a', 'role': 'owner'},
              ],
            })
          : _json({'apps': []});
    });
    final load = fetchRemoteApps(
      token: 'tok',
      client: client,
      baseUrl: 'https://one.example',
    );
    AuthConfig.setServerUrl('two.example'); // a profile switch mid-flight
    expect(await load, isEmpty);
    expect(hosts, ['one.example', 'one.example', 'one.example']);
  });

  test('the update-notice topic is the server\'s, on both lists; an older '
      'console sends none', () async {
    final client = MockClient((req) async {
      if (req.url.path == '/catalog/listings') {
        return _json({
          'listings': [
            {
              'appId': 'l1',
              'title': 'Listed',
              'topic': 'yyt.catalog.prod.l1',
              'artifacts': [_artifact('la', '1.0.0', 5)],
            },
            {
              'appId': 'l2',
              'title': 'Old',
              'artifacts': [_artifact('lb', '1.0.0', 4)],
            },
          ],
        });
      }
      return _json({
        'teams': [],
        'apps': [
          {
            ..._app('one', 't1', latest: _artifact('a1', '1.0.0', 3)),
            'topic': 'yyt.catalog.prod.one',
          },
          {
            ..._app('two', 't1', latest: _artifact('a2', '1.0.0', 2)),
            'topic': '',
          },
          {
            ..._app('three', 't1', latest: _artifact('a3', '1.0.0', 1)),
            'topic': 7,
          },
        ],
      });
    });
    final apps = await fetchRemoteApps(token: 'tok', client: client);
    expect(
      {for (final a in apps) a.id: a.topic},
      {'one': 'yyt.catalog.prod.one', 'two': null, 'three': null},
    );
    final listed = await fetchPublicListings(token: 'tok', client: client);
    expect(
      {for (final a in listed) a.id: a.topic},
      {'l1': 'yyt.catalog.prod.l1', 'l2': null},
    );
  });

  group('platform filter', () {
    Map<String, Object?> art(
      String id,
      String platform,
      int createdAt, {
      Map<String, String> tags = const {},
    }) => {
      'id': id,
      'url': 'https://cdn.example/$id',
      'platform': platform,
      'size': 1,
      'tags': {'version': '1.0.0', ...tags},
      'createdAt': createdAt,
    };

    test('the app list sends the chosen platform, and all omits it', () async {
      final queries = <Map<String, String>>[];
      final client = MockClient((req) async {
        queries.add(req.url.queryParameters);
        return _json({
          'apps': [
            _app('i', 't', latest: art('ai', 'ios', 3)),
            _app('b', 't', latest: art('ab', 'bin', 2)),
          ],
          'teams': [],
        });
      });
      final ios = await fetchRemoteApps(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.ios,
      );
      // An older console ignores the filter: the other platform is dropped.
      expect(ios.map((a) => a.id), ['i']);
      final all = await fetchRemoteApps(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.all,
      );
      expect(all.map((a) => a.id), ['i', 'b']);
      expect(queries, [
        {'artifacts': 'summary', 'platform': 'ios'},
        {'artifacts': 'summary'},
      ]);
    });

    test('bundleIds are read next to applicationIds', () async {
      final client = MockClient(
        (req) async => _json({
          'apps': [
            {
              ..._app(
                'i',
                't',
                latest: art('ai', 'ios', 3, tags: {'bundle_id': 'life.yyt.i'}),
                applicationIds: ['p.i'],
              ),
              'bundleIds': ['life.yyt.i', 'life.yyt.i.beta', 7, ''],
            },
          ],
          'teams': [],
        }),
      );
      final app = (await fetchRemoteApps(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.ios,
      )).single;
      expect(app.bundleIds, ['life.yyt.i', 'life.yyt.i.beta']);
      expect(app.applicationIds, ['p.i']);
      expect(app.installCheckApplicationIds, ['life.yyt.i', 'life.yyt.i.beta']);
    });

    test('artifacts and listings send the chosen platform; all omits '
        'it', () async {
      final seen = <Uri>[];
      final client = MockClient((req) async {
        seen.add(req.url);
        if (req.url.path == '/catalog/listings') {
          return _json({
            'listings': [
              {
                'appId': 'ca_1',
                'appName': 'one',
                'title': 'One',
                'artifacts': [
                  art('a', 'android', 1),
                  art('w', 'windows', 5),
                  art('i', 'ios', 3, tags: {'bundle_id': 'life.yyt.one'}),
                ],
                'latestArtifact': art('w', 'windows', 5),
                'applicationIds': ['p.one'],
                'bundleIds': ['life.yyt.one'],
              },
            ],
          });
        }
        return _json({'artifacts': []});
      });
      for (final p in CatalogPlatform.values) {
        await fetchAppArtifacts(
          appId: 'ca_1',
          token: 'tok',
          client: client,
          platform: p,
        );
      }
      expect(seen.map((u) => u.queryParameters), [
        {'platform': 'ios'},
        {'platform': 'android'},
        <String, String>{},
      ]);
      expect(seen.last.hasQuery, isFalse);

      seen.clear();
      final ios = (await fetchPublicListings(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.ios,
      )).single;
      expect(ios.latestArtifact.id, 'i');
      expect(ios.package, 'life.yyt.one');
      expect(ios.bundleIds, ['life.yyt.one']);
      // `all` takes the newest build of any platform.
      final all = (await fetchPublicListings(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.all,
      )).single;
      expect(all.latestArtifact.id, 'w');
      expect(seen.map((u) => u.queryParameters), [
        {'platform': 'ios'},
        <String, String>{},
      ]);
    });
  });

  // Shapes of two prod apps (2026-12-09): one whose ad-hoc IPA came after
  // its APK, one whose App Store IPA came after its ad-hoc IPA.
  group('the row stands for the build this device installs', () {
    Map<String, Object?> apk(String id, int at) => {
      'id': id,
      'url': 'https://cdn.example/$id/app-release.apk',
      'platform': 'android',
      'size': 1,
      'tags': {'version': '1.0.34', 'application_id': 'com.example.soty'},
      'createdAt': at,
    };
    Map<String, Object?> ipa(String id, int at, String method) => {
      'id': id,
      'url': 'https://cdn.example/$id/app.ipa',
      'platform': 'ios',
      'size': 1,
      'tags': {
        'version': '1.0.34',
        'build_number': '35',
        'bundle_id': 'com.example.soty',
        'distribution_method': method,
      },
      'createdAt': at,
      if (method == 'ad-hoc')
        'ios': {
          'manifestUrl': 'https://cdn.example/$id/manifest.plist',
          'installUrl': 'itms-services://?action=download-manifest',
        },
    };
    final sotyBuilds = [ipa('adhoc', 20, 'ad-hoc'), apk('apk', 10)];
    final ornamentBuilds = [
      ipa('store', 30, 'app-store'),
      apk('apk', 25),
      ipa('adhoc', 20, 'ad-hoc'),
    ];
    http.Client serving(List<Map<String, Object?>> builds) =>
        MockClient((req) async {
          if (req.url.path == '/catalog/listings') {
            return _json({
              'listings': [
                {
                  'appId': 'ca_s',
                  'appName': 'soty',
                  'title': 'Tycoon',
                  'artifacts': builds,
                  'latestArtifact': builds.first,
                },
              ],
            });
          }
          return _json({
            'apps': [
              {
                ..._app('ca_s', 't', latest: builds.first),
                'access': 'listing',
                'artifacts': builds,
              },
            ],
            'teams': [],
          });
        });

    tearDown(() => debugDefaultTargetPlatformOverride = null);

    test('Android under all: the APK, not the newer IPA', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      final client = serving(sotyBuilds);
      final listed = (await fetchPublicListings(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.all,
      )).single;
      expect(listed.latestArtifact.id, 'apk');
      expect(listed.builds.map((b) => b.id), ['adhoc', 'apk']);
      final app = (await fetchRemoteApps(
        token: 'tok',
        client: client,
        platform: CatalogPlatform.all,
      )).single;
      expect(app.latestArtifact.id, 'apk');
      expect(app.builds.map((b) => b.id), ['adhoc', 'apk']);
    });

    test('iPhone under ios: the ad-hoc IPA, not the newer App Store one; '
        'builds keep only the filter\'s platform', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      final client = serving(ornamentBuilds);
      for (final app in [
        (await fetchPublicListings(
          token: 'tok',
          client: client,
          platform: CatalogPlatform.ios,
        )).single,
        (await fetchRemoteApps(
          token: 'tok',
          client: client,
          platform: CatalogPlatform.ios,
        )).single,
      ]) {
        expect(app.latestArtifact.id, 'adhoc');
        expect(app.builds.map((b) => b.id), ['store', 'adhoc']);
      }
    });

    test('nothing installable: the newest matching build stands in', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      final app = (await fetchPublicListings(
        token: 'tok',
        client: serving([ipa('store', 30, 'app-store')]),
        platform: CatalogPlatform.all,
      )).single;
      expect(app.latestArtifact.id, 'store');
    });

    test(
      'an older console without artifacts keeps its latestArtifact',
      () async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        final client = MockClient(
          (req) async => _json({
            'apps': [_app('ca_o', 't', latest: ipa('adhoc', 20, 'ad-hoc'))],
            'teams': [],
          }),
        );
        final app = (await fetchRemoteApps(
          token: 'tok',
          client: client,
          platform: CatalogPlatform.all,
        )).single;
        expect(app.latestArtifact.id, 'adhoc');
        expect(app.builds, isEmpty);
      },
    );
  });
}
