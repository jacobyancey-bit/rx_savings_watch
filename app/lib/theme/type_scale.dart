import 'package:flutter/material.dart';

/// The one type scale for Rx Savings Watch.
///
/// Mirrors the `--fs-*` / `--lh-*` CSS variables in web/index.html so the landing
/// page and the embedded web app read as one product. Change both together.
/// Widgets use these steps (or the TextTheme built from them), never raw numbers.
abstract final class TypeScale {
  /// Labels, captions, chips, badges, fine print.
  static const double xs = 12;

  /// Secondary body copy, buttons, list rows.
  static const double sm = 14;

  /// Body copy, card and section titles.
  static const double md = 16;

  /// Panel titles, key figures.
  static const double lg = 20;

  /// Page titles.
  static const double xl = 24;

  /// Display (landing H1 only).
  static const double xxl = 40;

  /// Line height for body text.
  static const double bodyHeight = 1.5;

  /// Line height for headings and single-line labels.
  static const double headingHeight = 1.2;

  /// Bundled in pubspec.yaml (assets/google_fonts/), weights 400, 600, 700, 800.
  static const String fontFamily = 'Plus Jakarta Sans';

  /// Material TextTheme on the scale: 400 body, 600 titles/labels, 700 headlines.
  static TextTheme textTheme({required Color ink, required Color muted}) {
    TextStyle s(double size, FontWeight w, double h, Color c, [double ls = 0]) =>
        TextStyle(
          fontFamily: fontFamily,
          fontSize: size,
          fontWeight: w,
          height: h,
          letterSpacing: ls,
          color: c,
        );
    const w4 = FontWeight.w400, w6 = FontWeight.w600, w7 = FontWeight.w700;
    return TextTheme(
      displayLarge: s(xxl, w7, headingHeight, ink, -1.0),
      displayMedium: s(xxl, w7, headingHeight, ink, -1.0),
      displaySmall: s(xxl, w7, headingHeight, ink, -1.0),
      headlineLarge: s(xl, w7, headingHeight, ink, -0.5),
      headlineMedium: s(xl, w7, headingHeight, ink, -0.5),
      headlineSmall: s(xl, w7, headingHeight, ink, -0.5),
      titleLarge: s(lg, w6, headingHeight, ink, -0.3),
      titleMedium: s(md, w6, headingHeight, ink, -0.2),
      titleSmall: s(sm, w6, headingHeight, ink, -0.1),
      bodyLarge: s(md, w4, bodyHeight, ink),
      bodyMedium: s(sm, w4, bodyHeight, muted),
      bodySmall: s(xs, w4, bodyHeight, muted),
      labelLarge: s(sm, w6, headingHeight, ink),
      labelMedium: s(xs, w6, headingHeight, ink),
      labelSmall: s(xs, w6, headingHeight, ink, 0.2),
    );
  }
}
