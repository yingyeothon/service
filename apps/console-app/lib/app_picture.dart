/// The picture an app's avatar shows (docs/decisions.md *Catalog share links*
/// #14, app pictures in lists): its square icon, else its preview image, else
/// none and the avatar keeps its letters. App views, browse rows and the share
/// JSON twin all carry `icon` and `image` as `{url, sha256, width, height}`;
/// an older console omits them. Only an https URL is used.
class AppPicture {
  const AppPicture(this.url, {required this.width, required this.height});

  final String url;

  /// Pixels as uploaded; the avatar decodes the shorter side at the size shown.
  final int width;
  final int height;

  static AppPicture? fromAppJson(Map<String, dynamic> json) {
    for (final slot in const ['icon', 'image']) {
      final pic = json[slot];
      if (pic is! Map<String, dynamic>) continue;
      final url = pic['url'];
      final width = pic['width'];
      final height = pic['height'];
      if (url is String &&
          url.startsWith('https://') &&
          width is int &&
          height is int &&
          width > 0 &&
          height > 0) {
        return AppPicture(url, width: width, height: height);
      }
    }
    return null;
  }
}
