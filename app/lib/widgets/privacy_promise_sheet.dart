import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import '../theme/type_scale.dart';

/// Persistent, high-visibility privacy trust indicator designed for older adults
/// and privacy-conscious patients. Tapping opens the plain-English Privacy Promise.
class PrivacyTrustBanner extends StatelessWidget {
  final VoidCallback? onTap;

  const PrivacyTrustBanner({super.key, this.onTap});

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final bgColor = isDark ? Colors.teal.shade900.withValues(alpha: 0.45) : Colors.teal.shade50;
    final borderColor = isDark ? Colors.teal.shade600 : Colors.teal.shade300;
    final textColor = isDark ? Colors.teal.shade100 : Colors.teal.shade900;

    return Semantics(
      label: 'No account needed. Your medicine list stays only on this phone. Tap to learn how we protect your privacy.',
      button: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
        child: Material(
          color: bgColor,
          borderRadius: BorderRadius.circular(14),
          child: InkWell(
            onTap: onTap ?? () => PrivacyPromiseSheet.show(context),
            borderRadius: BorderRadius.circular(14),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: borderColor, width: 1.2),
              ),
              child: Row(
                children: [
                  Icon(Icons.verified_user, color: isDark ? Colors.teal.shade200 : Colors.teal.shade800, size: 24),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'No Account Needed • Private & Local',
                          style: TextStyle(
                            fontWeight: FontWeight.bold,
                            fontSize: TypeScale.sm,
                            color: textColor,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          kIsWeb
                              ? 'Your medicine list stays only in this browser — not synced to other devices.'
                              : 'Your medicine list stays only on this phone — not synced to other devices.',
                          style: TextStyle(
                            fontSize: TypeScale.sm,
                            color: textColor,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    'Learn how',
                    style: TextStyle(
                      fontSize: TypeScale.sm,
                      fontWeight: FontWeight.bold,
                      color: isDark ? Colors.teal.shade200 : Colors.teal.shade800,
                      decoration: TextDecoration.underline,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Plain-English modal sheet explaining the app's zero-data-collection guarantee.
class PrivacyPromiseSheet extends StatelessWidget {
  const PrivacyPromiseSheet({super.key});

  static void show(BuildContext context) {
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (_) => const PrivacyPromiseSheet(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(24, 16, 24, 24),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 44,
                  height: 5,
                  decoration: BoxDecoration(
                    color: Colors.grey.shade400,
                    borderRadius: BorderRadius.circular(4),
                  ),
                ),
              ),
              const SizedBox(height: 18),
              Row(
                children: [
                  Icon(Icons.verified_user, color: Colors.teal.shade700, size: 30),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Text(
                      'Our Privacy Promise',
                      style: theme.textTheme.headlineSmall?.copyWith(
                        fontWeight: FontWeight.bold,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Text(
                'Your health information belongs strictly to you. Rx Savings Watch is built so we never know who you are or what medicines you take.',
                style: theme.textTheme.bodyLarge?.copyWith(height: 1.45),
              ),
              const SizedBox(height: 18),
              _buildPromiseRow(
                context,
                icon: Icons.person_off_outlined,
                title: 'No Account or Sign-Up',
                description: 'We never ask for your name, email address, phone number, insurance ID, or birthday.',
              ),
              _buildPromiseRow(
                context,
                icon: kIsWeb ? Icons.laptop_outlined : Icons.phone_android_outlined,
                title: kIsWeb ? 'Stored Only in This Browser' : 'Stored Only on Your Phone',
                description: kIsWeb
                    ? 'Your medication list stays saved in this browser even after you close the page. Because there is no cloud account, it will not appear on other devices, and clearing browser site data or using Private/Incognito mode will clear it.'
                    : 'Your medication list is saved privately on this device—never uploaded to a cloud profile. Because there is no account, it will not automatically sync to other devices, and uninstalling the app removes it.',
              ),
              _buildPromiseRow(
                context,
                icon: Icons.shuffle_outlined,
                title: 'Anonymous Price & Generic Checks',
                description: 'Update checks send only public drug codes (no name, account, or device ID) via POST bodies, never in URL query strings, and add a few decoy common medicines. We use zero ad SDKs, zero analytics trackers, and zero cookies.',
              ),
              _buildPromiseRow(
                context,
                icon: Icons.location_off_outlined,
                title: 'Optional ZIP, Never GPS',
                description: 'If you enter a 5-digit ZIP code, it is saved on your device and only that ZIP (never your medication) is sent to look up licensed pharmacies in the public CMS NPI Registry. It is not stored or linked to you. We never request GPS location or use geofencing.',
              ),
              _buildPromiseRow(
                context,
                icon: Icons.open_in_new_outlined,
                title: 'External Pharmacy Links',
                description: 'If you click an external pharmacy or coupon button (such as Cost Plus Drugs, Amazon Pharmacy, GoodRx, or SingleCare), your browser navigates directly to that third party under its own privacy policy.',
              ),
              _buildPromiseRow(
                context,
                icon: Icons.gavel_outlined,
                title: 'Consumer Health Data Notice (WA / NV / US)',
                description: 'We do not sell, share, or build profiles from consumer health data. All personal medication lists, reminders, and refill dates remain strictly on your device. Standard hosting infrastructure processes transient network traffic without storing personal profiles.',
              ),
              _buildPromiseRow(
                context,
                icon: Icons.delete_sweep_outlined,
                title: 'You Are Always in Control',
                description: kIsWeb
                    ? 'You can erase your entire medicine list from this browser with one click in Settings at any time.'
                    : 'You can erase your entire medicine list from this phone with one tap in Settings at any time.',
              ),
              const SizedBox(height: 20),
              SizedBox(
                width: double.infinity,
                height: 52,
                child: FilledButton(
                  onPressed: () => Navigator.of(context).pop(),
                  child: const Text(
                    'Got It',
                    style: TextStyle(fontSize: TypeScale.md, fontWeight: FontWeight.bold),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildPromiseRow(
    BuildContext context, {
    required IconData icon,
    required String title,
    required String description,
  }) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            padding: const EdgeInsets.all(8),
            decoration: BoxDecoration(
              color: Colors.teal.withValues(alpha: 0.12),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Icon(icon, color: Colors.teal.shade700, size: 22),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.bold,
                    fontSize: TypeScale.md,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  description,
                  style: theme.textTheme.bodyMedium?.copyWith(height: 1.4),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
