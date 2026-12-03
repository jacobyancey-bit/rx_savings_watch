import 'package:flutter/material.dart';
import '../models/drug.dart';
import '../models/medication_reminder.dart';
import '../models/refill_info.dart';
import 'signal_badges.dart';
import 'savings_badge.dart';
import '../theme/type_scale.dart';

class DrugCard extends StatelessWidget {
  final Drug drug;
  final VoidCallback onTap;
  final VoidCallback onRemove;
  final MedicationReminder? reminder;
  final VoidCallback? onReminderTap;
  final VoidCallback? onToggleTaken;
  final RefillInfo? refill;
  final VoidCallback? onRefillTap;
  final VoidCallback? onMarkRefilled;

  const DrugCard({
    super.key,
    required this.drug,
    required this.onTap,
    required this.onRemove,
    this.reminder,
    this.onReminderTap,
    this.onToggleTaken,
    this.refill,
    this.onRefillTap,
    this.onMarkRefilled,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);

    final semanticLabel = '${drug.displayName}, ${drug.genericName}. '
        '${drug.commercialGenericAvailable ? "Generic launched. 2-Signal verified." : "Brand only."}'
        '${drug.hasActiveShortage ? " Active FDA supply shortage reported." : ""}';

    final isDark = theme.brightness == Brightness.dark;
    return Semantics(
      label: semanticLabel,
      button: true,
      child: Container(
        margin: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
        decoration: BoxDecoration(
          color: theme.colorScheme.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(
            color: drug.commercialGenericAvailable
                ? (isDark ? Colors.teal.shade600 : Colors.teal.shade200)
                : theme.colorScheme.outlineVariant,
            width: drug.commercialGenericAvailable ? 1.25 : 1.0,
          ),
          boxShadow: isDark
              ? const []
              : [
                  BoxShadow(
                    color: const Color(0xFF0A3A37).withValues(alpha: 0.045),
                    blurRadius: 12,
                    offset: const Offset(0, 3),
                  ),
                ],
        ),
        child: Material(
          color: Colors.transparent,
          borderRadius: BorderRadius.circular(16),
          child: InkWell(
            onTap: onTap,
            borderRadius: BorderRadius.circular(16),
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                // Top row: Brand & Generic name + Savings badge
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            drug.displayName,
                            style: theme.textTheme.titleMedium?.copyWith(
                              fontWeight: FontWeight.bold,
                              fontSize: TypeScale.lg,
                            ),
                          ),
                          const SizedBox(height: 4),
                          // onSurfaceVariant: 6.1:1 on white, 7.6:1 on the dark card (grey.shade600 was 3.9:1 in dark).
                          Text(
                            drug.subtitle,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: theme.colorScheme.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (drug.commercialGenericAvailable && drug.pricing != null)
                      SavingsBadge(pricing: drug.pricing),
                  ],
                ),

                const SizedBox(height: 16),

                // Shortage banner if active
                if (drug.hasActiveShortage) ...[
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    margin: const EdgeInsets.only(bottom: 16),
                    decoration: BoxDecoration(
                      color: Colors.orange.shade50,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: Colors.orange.shade300),
                    ),
                    child: Row(
                      children: [
                        Icon(Icons.warning_amber_rounded, size: 16, color: Colors.orange.shade800),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            'FDA Supply Shortage Active',
                            style: TextStyle(
                              fontSize: TypeScale.xs,
                              fontWeight: FontWeight.w600,
                              color: Colors.orange.shade900,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],

                // Plain-English generic prescription name & substitution guidance when available
                if (drug.commercialGenericAvailable || drug.isUnbrandedGeneric) ...[
                  Text(
                    drug.isUnbrandedGeneric
                        ? (drug.referenceBrands.isNotEmpty
                            ? 'Generic for: ${drug.referenceBrands.join(', ')}'
                            : 'Already a Generic Medication')
                        : 'Ask for: ${drug.genericName}',
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: TypeScale.sm,
                      fontWeight: FontWeight.bold,
                      color: theme.brightness == Brightness.dark
                          ? Colors.teal.shade200
                          : Colors.teal.shade800,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        drug.isAutoSubstitutable
                            ? Icons.local_pharmacy_outlined
                            : Icons.medical_information_outlined,
                        size: 16,
                        color: drug.isAutoSubstitutable
                            ? (theme.brightness == Brightness.dark ? Colors.teal.shade200 : Colors.teal.shade700)
                            : (theme.brightness == Brightness.dark ? Colors.indigo.shade200 : Colors.indigo.shade700),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          drug.substitutionPlainGuidance,
                          style: TextStyle(
                            fontSize: TypeScale.sm,
                            fontWeight: FontWeight.w400,
                            color: theme.colorScheme.onSurface,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),
                ],

                // Daily Medication Reminder, Taken Today, & Refill Tracker strip
                if (onReminderTap != null || onRefillTap != null) ...[
                  _buildActionStrip(context, theme),
                  // 8px, plus the 48px delete button's own padding, reads as ~16px.
                  const SizedBox(height: 8),
                ],

                // Signal badges row
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Flexible(
                      child: SignalBadges(
                        hasApprovedGeneric: drug.hasApprovedGeneric,
                        commercialGenericAvailable: drug.commercialGenericAvailable,
                        compact: true,
                      ),
                    ),
                    IconButton(
                      icon: Icon(Icons.delete_outline, size: 22, color: Colors.grey.shade600),
                      onPressed: onRemove,
                      tooltip: 'Remove from cabinet',
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
        ),
      ),
    );
  }

  /// One chip geometry for the whole strip: 12x8 padding, 16px icon, 6px gap, 12px semibold.
  static Widget _chip({
    required VoidCallback? onTap,
    required IconData icon,
    required String label,
    required Color fg,
    required Color bg,
    required Color border,
  }) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(20),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: border),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 16, color: fg),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                label,
                style: TextStyle(
                  fontSize: TypeScale.xs,
                  height: TypeScale.headingHeight,
                  fontWeight: FontWeight.w600,
                  color: fg,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildActionStrip(BuildContext context, ThemeData theme) {
    final isDark = theme.brightness == Brightness.dark;
    final r = reminder;
    final rf = refill;
    final chips = <Widget>[];

    // "Not set up yet" chips (Set Reminder, Track Refill) share one neutral style.
    final setupFg = theme.colorScheme.primary;
    final setupBg = isDark
        ? theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.5)
        : Colors.grey.shade100;
    final setupBorder = isDark ? Colors.grey.shade700 : Colors.grey.shade300;

    // 1. Reminder / Taken Today chips
    if (onReminderTap != null) {
      if (r == null) {
        chips.add(_chip(
          onTap: onReminderTap,
          icon: Icons.notifications_none_rounded,
          label: 'Set Reminder',
          fg: setupFg,
          bg: setupBg,
          border: setupBorder,
        ));
      } else {
        final taken = r.isTakenToday();
        chips.add(_chip(
          onTap: onReminderTap,
          icon: r.enabled
              ? Icons.notifications_active_outlined
              : Icons.notifications_off_outlined,
          label: r.enabled ? r.scheduleSummary : 'Paused • ${r.scheduleSummary}',
          fg: r.enabled
              ? (isDark ? Colors.teal.shade200 : Colors.teal.shade800)
              : Colors.grey.shade600,
          bg: r.enabled
              ? (isDark ? Colors.teal.withValues(alpha: 0.18) : Colors.teal.shade50)
              : (isDark ? Colors.grey.shade800 : Colors.grey.shade100),
          border: r.enabled
              ? (isDark ? Colors.teal.shade400 : Colors.teal.shade300)
              : Colors.grey.shade400,
        ));

        if (onToggleTaken != null) {
          chips.add(_chip(
            onTap: onToggleTaken,
            icon: taken ? Icons.check_circle : Icons.radio_button_unchecked,
            label: taken ? 'Taken Today' : 'Mark Taken',
            fg: taken
                ? (isDark ? Colors.green.shade200 : Colors.green.shade800)
                : theme.colorScheme.onSurface,
            bg: taken
                ? (isDark ? Colors.green.withValues(alpha: 0.22) : Colors.green.shade50)
                : (isDark ? Colors.grey.shade800 : Colors.grey.shade100),
            border: taken ? Colors.green.shade400 : Colors.grey.shade400,
          ));
        }
      }
    }

    // 2. Refill tracker chips
    if (onRefillTap != null) {
      if (rf == null) {
        chips.add(_chip(
          onTap: onRefillTap,
          icon: Icons.event_repeat_rounded,
          label: 'Track Refill',
          fg: setupFg,
          bg: setupBg,
          border: setupBorder,
        ));
      } else {
        final urgency = rf.urgency();
        Color bg;
        Color border;
        Color fg;
        IconData icon;
        switch (urgency) {
          case RefillUrgency.overdue:
            bg = isDark ? Colors.red.withValues(alpha: 0.22) : Colors.red.shade50;
            border = isDark ? Colors.red.shade400 : Colors.red.shade300;
            fg = isDark ? Colors.red.shade200 : Colors.red.shade900;
            icon = Icons.error_outline_rounded;
            break;
          case RefillUrgency.dueSoon:
            bg = isDark ? Colors.amber.withValues(alpha: 0.22) : Colors.amber.shade50;
            border = isDark ? Colors.amber.shade400 : Colors.amber.shade400;
            fg = isDark ? Colors.amber.shade200 : Colors.amber.shade900;
            icon = Icons.schedule_rounded;
            break;
          case RefillUrgency.ok:
            bg = isDark ? Colors.indigo.withValues(alpha: 0.18) : Colors.indigo.shade50;
            border = isDark ? Colors.indigo.shade400 : Colors.indigo.shade200;
            fg = isDark ? Colors.indigo.shade200 : Colors.indigo.shade900;
            icon = Icons.event_repeat_rounded;
            break;
        }

        final renewalTag = rf.needsDoctorRenewal ? ' • 0 left' : '';
        chips.add(_chip(
          onTap: onRefillTap,
          icon: icon,
          label: '${rf.statusLabel()} (${rf.nextRefillFormatted})$renewalTag',
          fg: fg,
          bg: bg,
          border: border,
        ));

        if (rf.isDueOrOverdue() && onMarkRefilled != null) {
          chips.add(_chip(
            onTap: onMarkRefilled,
            icon: Icons.refresh_rounded,
            label: 'Mark Refilled',
            fg: isDark ? Colors.teal.shade200 : Colors.teal.shade900,
            bg: isDark ? Colors.teal.withValues(alpha: 0.24) : Colors.teal.shade50,
            border: Colors.teal.shade400,
          ));
        }
      }
    }

    return Wrap(
      spacing: 8,
      runSpacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: chips,
    );
  }
}
