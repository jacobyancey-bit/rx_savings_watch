import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

// The app must never download fonts from Google at runtime (main.dart sets
// GoogleFonts.config.allowRuntimeFetching = false, and the privacy policy doesn't list Google Fonts).
// google_fonts then needs every weight the app uses bundled under assets/google_fonts/ with these names.
// (google_fonts falls back quietly when a weight is missing, so check the bundle itself.)
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const weights = ['Regular', 'Medium', 'SemiBold', 'Bold', 'ExtraBold']; // 400, 500, 600, 700, 800

  test('every Plus Jakarta Sans weight the app uses is bundled', () async {
    final manifest = await AssetManifest.loadFromAssetBundle(rootBundle);
    final assets = manifest.listAssets().toSet();
    for (final w in weights) {
      expect(assets, contains('assets/google_fonts/PlusJakartaSans-$w.ttf'), reason: '$w weight not bundled');
    }
    expect(assets, contains('assets/google_fonts/OFL.txt'), reason: 'the font licence must ship with the fonts');
  });
}
