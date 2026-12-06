import 'package:flutter/material.dart';
import 'package:yyt_console/app_picture.dart';
import 'package:yyt_console/app_theme.dart';

/// An app's avatar: its [picture] (`AppPicture.fromAppJson`) in a rounded
/// square, or its initials on [color] while there is none, while it loads and
/// when it fails to load.
class AppAvatar extends StatelessWidget {
  const AppAvatar({
    super.key,
    required this.name,
    required this.color,
    this.picture,
    this.size = 44,
  });

  final String name;
  final Color color;
  final AppPicture? picture;
  final double size;

  @override
  Widget build(BuildContext context) {
    final letters = _letters(context);
    final pic = picture;
    if (pic == null) return letters;
    // Decode the shorter side at the size shown (cover crops the longer one):
    // sharp on screen, and a 4096 px upload never decodes at full size.
    final px = (size * MediaQuery.devicePixelRatioOf(context)).ceil();
    final wide = pic.width >= pic.height;
    return ClipRRect(
      borderRadius: BorderRadius.circular(size * 0.32),
      child: Image.network(
        pic.url,
        cacheWidth: wide ? null : px,
        cacheHeight: wide ? px : null,
        width: size,
        height: size,
        fit: BoxFit.cover,
        // The name is the text beside the avatar: read once, not twice.
        excludeFromSemantics: true,
        // No frame yet (loading): the letters hold the place.
        frameBuilder: (context, child, frame, sync) =>
            frame == null ? letters : child,
        errorBuilder: (context, error, stack) => letters,
      ),
    );
  }

  Widget _letters(BuildContext context) => ExcludeSemantics(
    child: Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(size * 0.32),
      ),
      child: Center(
        child: Text(
          initials(name),
          style: Theme.of(context).textTheme.titleSmall?.copyWith(
            color: CatalogPalette.ink,
            fontWeight: FontWeight.w800,
          ),
        ),
      ),
    ),
  );

  static String initials(String value) {
    final words = value
        .trim()
        .split(RegExp(r'\s+'))
        .where((word) => word.isNotEmpty)
        .take(2)
        .map((word) => word.substring(0, 1).toUpperCase())
        .join();
    if (words.isNotEmpty) {
      return words;
    }

    final trimmed = value.trim();
    if (trimmed.isEmpty) {
      return '?';
    }
    final end = trimmed.length >= 2 ? 2 : trimmed.length;
    return trimmed.substring(0, end).toUpperCase();
  }
}
