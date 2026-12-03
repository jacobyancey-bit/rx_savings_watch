import 'package:flutter/widgets.dart';

/// No-op outside the web: native apps own the whole screen.
class PanelHeight {
  static void reportContent(double? height) {}
  static final NavigatorObserver observer = NavigatorObserver();
}
