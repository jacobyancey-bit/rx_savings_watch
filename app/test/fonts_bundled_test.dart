import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rx_savings_watch/theme/type_scale.dart';

// Plus Jakarta Sans is a pubspec font (never fetched at runtime: the privacy policy doesn't
// list Google Fonts). Flutter falls back quietly to a synthetic bold when a weight is missing,
// so check the font manifest itself. web/index.html loads the same files by URL.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('every Plus Jakarta Sans weight the app uses is a bundled font', () async {
    final manifest = jsonDecode(await rootBundle.loadString('FontManifest.json')) as List;
    final family = manifest.cast<Map>().firstWhere(
      (f) => f['family'] == TypeScale.fontFamily,
      orElse: () => fail('${TypeScale.fontFamily} missing from FontManifest.json'),
    );
    final weights = {
      for (final f in (family['fonts'] as List).cast<Map>())
        (f['weight'] as int? ?? 400): f['asset'] as String,
    };
    expect(weights, {
      400: 'assets/google_fonts/PlusJakartaSans-Regular.ttf',
      600: 'assets/google_fonts/PlusJakartaSans-SemiBold.ttf',
      700: 'assets/google_fonts/PlusJakartaSans-Bold.ttf',
      800: 'assets/google_fonts/PlusJakartaSans-ExtraBold.ttf',
    });
    final assets = (await AssetManifest.loadFromAssetBundle(rootBundle)).listAssets();
    expect(assets, contains('assets/google_fonts/OFL.txt'), reason: 'the font licence must ship with the fonts');
  });

  // One type scale (lib/theme/type_scale.dart, mirrored in web/index.html): widgets use its
  // steps, never raw sizes, and only the 400/600/700 weights.
  test('widgets use the type scale, not hard-coded sizes or extra weights', () {
    final offenders = <String>[];
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>()) {
      if (!f.path.endsWith('.dart') || f.path.contains('${Platform.pathSeparator}theme${Platform.pathSeparator}')) continue;
      final lines = f.readAsLinesSync();
      for (var i = 0; i < lines.length; i++) {
        if (RegExp(r'fontSize:\s*[0-9]').hasMatch(lines[i]) ||
            RegExp(r'FontWeight\.w(100|200|300|500|800|900)').hasMatch(lines[i])) {
          offenders.add('${f.path}:${i + 1}: ${lines[i].trim()}');
        }
      }
    }
    expect(offenders, isEmpty);
  });
}
