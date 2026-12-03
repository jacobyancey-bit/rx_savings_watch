import 'package:flutter/material.dart';
import '../theme/type_scale.dart';

class SignalBadges extends StatelessWidget {
  final bool hasApprovedGeneric;
  final bool commercialGenericAvailable;
  final bool compact;

  const SignalBadges({
    super.key,
    required this.hasApprovedGeneric,
    required this.commercialGenericAvailable,
    this.compact = false,
  });

  @override
  Widget build(BuildContext context) {
    if (compact) {
      final isDark = Theme.of(context).brightness == Brightness.dark;
      // Light theme: pale pill with dark text. Dark theme: a tint of the same hue with light
      // text, so the pill sits in the dark UI instead of glowing on it.
      if (hasApprovedGeneric && commercialGenericAvailable) {
        return _pill(
          icon: Icons.verified,
          label: 'Generic Available Now',
          fg: isDark ? Colors.green.shade300 : Colors.green.shade900,
          iconColor: isDark ? Colors.green.shade300 : Colors.green.shade800,
          bg: isDark ? Colors.green.withValues(alpha: 0.16) : Colors.green.shade50,
          border: isDark ? Colors.green.shade400.withValues(alpha: 0.5) : Colors.green.shade700,
        );
      } else if (hasApprovedGeneric) {
        return _pill(
          icon: Icons.pending_actions,
          label: 'FDA Approved — Coming Soon',
          fg: isDark ? Colors.amber.shade300 : Colors.amber.shade900,
          iconColor: isDark ? Colors.amber.shade300 : Colors.amber.shade900,
          bg: isDark ? Colors.amber.withValues(alpha: 0.16) : Colors.amber.shade50,
          border: isDark ? Colors.amber.shade400.withValues(alpha: 0.5) : Colors.amber.shade700,
        );
      } else {
        return _pill(
          icon: Icons.lock_clock,
          label: 'Brand Name Only',
          fg: isDark ? Colors.grey.shade300 : Colors.grey.shade800,
          iconColor: isDark ? Colors.grey.shade400 : Colors.grey.shade700,
          bg: isDark ? Colors.white.withValues(alpha: 0.06) : Colors.grey.shade100,
          border: isDark ? Colors.grey.shade600 : Colors.grey.shade500,
        );
      }
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            _buildSignalChip(
              title: 'Signal 1: Regulatory FDA Approval',
              isVerified: hasApprovedGeneric,
              activeColor: Colors.teal,
              icon: Icons.check_circle_outline,
            ),
          ],
        ),
        const SizedBox(height: 6),
        Row(
          children: [
            _buildSignalChip(
              title: 'Signal 2: Commercial Distribution & Pricing',
              isVerified: commercialGenericAvailable,
              activeColor: Colors.blue,
              icon: Icons.local_shipping_outlined,
            ),
          ],
        ),
      ],
    );
  }

  static Widget _pill({
    required IconData icon,
    required String label,
    required Color fg,
    required Color iconColor,
    required Color bg,
    required Color border,
  }) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: border),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 16, color: iconColor),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              label,
              style: TextStyle(
                fontSize: TypeScale.xs,
                height: TypeScale.headingHeight,
                fontWeight: FontWeight.w700,
                color: fg,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSignalChip({
    required String title,
    required bool isVerified,
    required Color activeColor,
    required IconData icon,
  }) {
    return Builder(
      builder: (context) {
        final theme = Theme.of(context);
        final isDark = theme.brightness == Brightness.dark;
        return Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          decoration: BoxDecoration(
            color: isVerified
                ? activeColor.withValues(alpha: isDark ? 0.18 : 0.09)
                : theme.colorScheme.surfaceContainerLow,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(
              color: isVerified
                  ? activeColor.withValues(alpha: isDark ? 0.6 : 0.7)
                  : theme.colorScheme.outlineVariant,
              width: 1,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                isVerified ? Icons.check_circle : Icons.radio_button_unchecked,
                size: 16,
                color: isVerified ? activeColor : theme.colorScheme.onSurfaceVariant,
              ),
              const SizedBox(width: 6),
              Text(
                title,
                style: TextStyle(
                  fontSize: TypeScale.xs,
                  fontWeight: isVerified ? FontWeight.bold : FontWeight.normal,
                  color: theme.colorScheme.onSurface,
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
