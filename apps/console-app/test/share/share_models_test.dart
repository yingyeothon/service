import 'package:flutter_test/flutter_test.dart';
import 'package:yyt_console/share/share_models.dart';

Map<String, Object?> _build(
  String id,
  String platform,
  String file,
  int at, {
  bool adHoc = false,
}) => {
  'id': id,
  'url': 'https://cdn.example/$id/$file',
  'platform': platform,
  'size': 1,
  'tags': {'version': '1.0.0'},
  'createdAt': at,
  if (adHoc)
    'ios': {
      'manifestUrl': 'https://cdn.example/$id/manifest.plist',
      'installUrl': 'itms-services://?action=download-manifest',
    },
};

void main() {
  test('a newer AAB or App Store IPA never hides the build that installs', () {
    final app = SharedApp.fromJson({
      'kind': 'public',
      'appId': 'ca_1',
      'appName': 'one',
      'artifacts': [
        _build('store', 'ios', 'Store.ipa', 40),
        _build('aab', 'android', 'app.aab', 30),
        _build('adhoc', 'ios', 'Runner.ipa', 20, adHoc: true),
        _build('apk', 'android', 'app-release.apk', 10),
      ],
    });
    expect(app.installableAndroid?.id, 'apk');
    expect(app.installableIos?.id, 'adhoc');
  });

  test('nothing installable: no build is offered', () {
    final app = SharedApp.fromJson({
      'artifacts': [
        _build('store', 'ios', 'Store.ipa', 40),
        _build('aab', 'android', 'app.aab', 30),
      ],
    });
    expect(app.installableAndroid, isNull);
    expect(app.installableIos, isNull);
  });
}
