import 'dart:js_interop';

import 'package:flutter/widgets.dart';

@JS('window.rxSetAppContentHeight')
external JSFunction? get _setHeight;

/// Lets the landing page size the embedded app panel to its content (web/index.html).
///
/// The home screen reports how tall the cabinet tab's content is; anything else (other tabs,
/// pushed pages, bottom sheets, dialogs) reports null, which asks for the full panel height.
class PanelHeight {
  static double? _content;
  static int _routes = 0;
  static double? _sent = -1;

  /// Content height of the cabinet tab in logical pixels, or null for "use the full height".
  static void reportContent(double? height) {
    _content = height?.ceilToDouble();
    _send();
  }

  static void _send() {
    final value = _routes > 1 ? null : _content;
    if (value == _sent) return;
    _sent = value;
    try {
      _setHeight?.callAsFunction(null, value?.toJS);
    } catch (_) {}
  }

  /// Counts routes on the root navigator so sheets and pages get the full height.
  static final NavigatorObserver observer = _Observer();
}

class _Observer extends NavigatorObserver {
  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    PanelHeight._routes++;
    PanelHeight._send();
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    PanelHeight._routes--;
    PanelHeight._send();
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    PanelHeight._routes--;
    PanelHeight._send();
  }
}
