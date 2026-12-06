import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:yyt_console/app_avatar.dart';
import 'package:yyt_console/app_picture.dart';

Widget _wrap(Widget child) => MaterialApp(home: Scaffold(body: child));

void main() {
  test('the picture is the icon, else the image, and https only', () {
    Map<String, dynamic> pic(String url, [int w = 512, int h = 512]) => {
      'url': url,
      'width': w,
      'height': h,
    };
    final both = AppPicture.fromAppJson({
      'icon': pic('https://cdn/i.png'),
      'image': pic('https://cdn/m.png', 1024, 500),
    })!;
    expect(both.url, 'https://cdn/i.png');
    final image = AppPicture.fromAppJson({
      'icon': null,
      'image': pic('https://cdn/m.png', 1024, 500),
    })!;
    expect(
      [image.url, image.width, image.height],
      ['https://cdn/m.png', 1024, 500],
    );
    expect(AppPicture.fromAppJson({'icon': pic('http://cdn/i.png')}), isNull);
    // An older console sends neither.
    expect(AppPicture.fromAppJson({'name': 'x'}), isNull);
  });

  testWidgets('letters without a picture', (tester) async {
    await tester.pumpWidget(
      _wrap(const AppAvatar(name: 'night owl', color: Colors.amber)),
    );
    expect(find.text('NO'), findsOneWidget);
    expect(find.byType(Image), findsNothing);
  });

  testWidgets('the picture when there is one, letters when it fails to load', (
    tester,
  ) async {
    await tester.pumpWidget(
      _wrap(
        const AppAvatar(
          name: 'sample',
          color: Colors.amber,
          picture: AppPicture(
            'https://cdn.example/image/sample.png',
            width: 1024,
            height: 500,
          ),
        ),
      ),
    );
    final image = tester.widget<Image>(find.byType(Image));
    // Until a frame arrives the letters hold the place.
    expect(find.text('S'), findsOneWidget);
    // A wide picture decodes its height at the size shown (44 px at the
    // test view's 3x).
    final resized = image.image as ResizeImage;
    expect(resized.imageProvider, isA<NetworkImage>());
    expect([resized.width, resized.height], [null, 132]);
    // The test binding answers every HTTP request with 400: the load fails.
    await tester.runAsync(() => Future<void>.delayed(Duration.zero));
    await tester.pumpAndSettle();
    expect(find.text('S'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
