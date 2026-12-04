import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:rx_savings_watch/config/partner_links.dart';
import 'package:rx_savings_watch/models/drug.dart';
import 'package:rx_savings_watch/models/patient_cabinet.dart';
import 'package:rx_savings_watch/providers/cabinet_provider.dart';
import 'package:rx_savings_watch/services/api_service.dart';
import 'package:rx_savings_watch/services/notification_service.dart';
import 'package:rx_savings_watch/services/storage_service.dart';
import 'package:rx_savings_watch/services/subscription_service.dart';
import 'package:rx_savings_watch/widgets/cabinet_switcher_sheet.dart';
import 'package:url_launcher/link.dart';

class _FakeStorage extends StorageService {
  List<PatientCabinet> cabinets;
  String activeId;

  _FakeStorage({List<PatientCabinet>? initialCabinets})
    : cabinets = initialCabinets ?? [PatientCabinet.emptyDefault()],
      activeId = (initialCabinets != null && initialCabinets.isNotEmpty)
          ? initialCabinets.first.id
          : PatientCabinet.defaultId;

  @override
  Future<List<PatientCabinet>> loadCabinets() async => List.from(cabinets);

  @override
  Future<void> saveCabinets(List<PatientCabinet> next) async {
    cabinets = List.from(next);
  }

  @override
  Future<String> getActiveCabinetId() async => activeId;

  @override
  Future<void> saveActiveCabinetId(String id) async {
    activeId = id;
  }

  @override
  Future<String?> getCustomServerUrl() async => null;
  @override
  Future<String?> getLastCheckedTimestamp() async => null;
  @override
  Future<bool> getAllowLaunchNotifications() async => true;
  @override
  Future<bool> getAllowShortageNotifications() async => true;
  @override
  Future<double> getTextScale() async => 1.0;
  @override
  Future<String?> getLocalZipCode() async => null;
}

class _FakeApi extends ApiService {
  @override
  Future<Map<String, dynamic>> checkUpdates({
    required List<String> rxcuis,
    String? lastChecked,
    bool enableChaffing = false,
  }) async => {
    'drugs': [],
    'checked_at': '2026-12-03T12:00:00Z',
    'updates_found': 0,
  };
}

class _FakeNotifs extends NotificationService {
  @override
  Future<void> scheduleDailyMedicationReminder(
    dynamic reminder, {
    String cabinetId = 'default',
  }) async {}

  @override
  Future<void> cancelMedicationReminders(
    String rxcui, {
    String cabinetId = 'default',
  }) async {}

  @override
  Future<void> scheduleRefillReminder(
    dynamic refill, {
    String cabinetId = 'default',
  }) async {}

  @override
  Future<void> cancelRefillReminder(
    String rxcui, {
    String cabinetId = 'default',
  }) async {}
}

class _FakeSubscriptionService extends SubscriptionService {
  bool _plus;
  final bool supported;
  final bool purchaseSucceeds;
  int presentPaywallCalls = 0;

  _FakeSubscriptionService({
    bool initialPlus = false,
    this.supported = true,
    this.purchaseSucceeds = false,
  }) : _plus = initialPlus;

  @override
  bool get isSupported => supported;

  @override
  bool get isCaregiverPlus => _plus;

  @override
  Future<({bool active, String? message})> presentPaywall() async {
    presentPaywallCalls++;
    if (purchaseSucceeds) {
      _plus = true;
      notifyListeners();
      return (active: true, message: 'Welcome to Rx Savings Watch Plus!');
    }
    return (active: false, message: null);
  }
}

Widget _buildHost({
  required CabinetProvider cabinet,
  required SubscriptionService sub,
}) {
  return MultiProvider(
    providers: [
      ChangeNotifierProvider<CabinetProvider>.value(value: cabinet),
      ChangeNotifierProvider<SubscriptionService>.value(value: sub),
    ],
    child: MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (ctx) => Center(
            child: ElevatedButton(
              onPressed: () => CabinetSwitcherSheet.show(ctx),
              child: const Text('Open Switcher'),
            ),
          ),
        ),
      ),
    ),
  );
}

void main() {
  group('CabinetSwitcherSheet Free vs. Caregiver Plus gating', () {
    testWidgets(
      'Free user tapping Add on 2nd cabinet calls presentPaywall and stays at 1 cabinet if cancelled',
      (tester) async {
        final cabinet = CabinetProvider(
          storageService: _FakeStorage(),
          apiService: _FakeApi(),
          notificationService: _FakeNotifs(),
        );
        final sub = _FakeSubscriptionService(
          initialPlus: false,
          purchaseSucceeds: false,
        );

        await tester.pumpWidget(_buildHost(cabinet: cabinet, sub: sub));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();

        // Button must remain enabled (triggers paywall, never onPressed: null)
        final addBtn = find.text(
          'Add Patient / Family Cabinet (Caregiver Plus)',
        );
        expect(addBtn, findsOneWidget);

        await tester.tap(addBtn);
        await tester.pumpAndSettle();

        expect(sub.presentPaywallCalls, 1);
        // Cancelled paywall must NOT open create dialog
        expect(find.text('Add Patient Cabinet'), findsNothing);
        expect(cabinet.cabinets.length, 1);
      },
    );

    testWidgets(
      'Free user purchasing Plus from paywall continues directly into create dialog',
      (tester) async {
        final cabinet = CabinetProvider(
          storageService: _FakeStorage(),
          apiService: _FakeApi(),
          notificationService: _FakeNotifs(),
        );
        final sub = _FakeSubscriptionService(
          initialPlus: false,
          purchaseSucceeds: true,
        );

        await tester.pumpWidget(_buildHost(cabinet: cabinet, sub: sub));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();

        await tester.tap(
          find.text('Add Patient / Family Cabinet (Caregiver Plus)'),
        );
        await tester.pumpAndSettle();

        expect(sub.presentPaywallCalls, 1);
        expect(sub.isCaregiverPlus, isTrue);
        // Automatically continued into _showCreateOrEditDialog
        expect(find.text('Add Patient Cabinet'), findsOneWidget);

        await tester.enterText(find.byType(TextField), 'Mom');
        await tester.tap(find.text('Create'));
        await tester.pumpAndSettle();

        expect(cabinet.cabinets.length, 2);
        expect(cabinet.activeCabinet.name, 'Mom');
      },
    );

    testWidgets(
      'Grandfathered free user keeps read/edit access to existing multi-cabinets while Add opens paywall',
      (tester) async {
        final mom = PatientCabinet(
          id: 'cab_mom',
          name: 'Mom',
          colorValue: PatientCabinet.palette[1],
          drugs: [
            Drug(
              rxcui: '1364430',
              brandName: 'Eliquis',
              genericName: 'apixaban',
            ),
          ],
        );
        final cabinet = CabinetProvider(
          storageService: _FakeStorage(
            initialCabinets: [PatientCabinet.emptyDefault(), mom],
          ),
          apiService: _FakeApi(),
          notificationService: _FakeNotifs(),
        );
        final sub = _FakeSubscriptionService(
          initialPlus: false,
          purchaseSucceeds: false,
        );

        await tester.pumpWidget(_buildHost(cabinet: cabinet, sub: sub));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();

        // Both cabinets are shown
        expect(find.text('My Cabinet'), findsOneWidget);
        expect(find.text('Mom'), findsOneWidget);

        // Grandfathered user can still edit (rename) Mom's cabinet without paywall
        await tester.tap(find.byIcon(Icons.more_vert).last);
        await tester.pumpAndSettle();
        await tester.tap(find.text('Rename / Color'));
        await tester.pumpAndSettle();
        expect(find.text('Edit Cabinet'), findsOneWidget);
        await tester.enterText(find.byType(TextField), 'Mom Rx');
        await tester.tap(find.text('Save'));
        await tester.pumpAndSettle();

        expect(sub.presentPaywallCalls, 0);
        expect(cabinet.cabinets.any((c) => c.name == 'Mom Rx'), isTrue);

        // Attempting to add a 3rd cabinet invokes paywall
        await tester.tap(
          find.text('Add Patient / Family Cabinet (Caregiver Plus)'),
        );
        await tester.pumpAndSettle();
        expect(sub.presentPaywallCalls, 1);
        expect(cabinet.cabinets.length, 2);
      },
    );

    testWidgets(
      'Caregiver Plus user can add up to 25 cabinets and button disables at 25',
      (tester) async {
        final twentyFour = <PatientCabinet>[
          PatientCabinet.emptyDefault(),
          for (var i = 2; i <= 24; i++)
            PatientCabinet(
              id: 'cab_$i',
              name: 'Member $i',
              colorValue:
                  PatientCabinet.palette[i % PatientCabinet.palette.length],
            ),
        ];
        final cabinet = CabinetProvider(
          storageService: _FakeStorage(initialCabinets: twentyFour),
          apiService: _FakeApi(),
          notificationService: _FakeNotifs(),
        );
        final sub = _FakeSubscriptionService(initialPlus: true);

        await tester.pumpWidget(_buildHost(cabinet: cabinet, sub: sub));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();

        // At 24 cabinets, Plus user opens create dialog directly (no paywall)
        await tester.tap(find.text('Add Patient / Family Cabinet'));
        await tester.pumpAndSettle();
        expect(sub.presentPaywallCalls, 0);
        expect(find.text('Add Patient Cabinet'), findsOneWidget);

        await tester.enterText(find.byType(TextField), 'Member 25');
        await tester.tap(find.text('Create'));
        await tester.pumpAndSettle();
        expect(cabinet.cabinets.length, PatientCabinet.maxCabinets);

        // Re-open switcher at 25 cabinets -> Plus cap reached
        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();
        expect(find.text('Maximum 25 cabinets reached'), findsOneWidget);
      },
    );

    testWidgets(
      'Unsupported platform (Web) shows Android Caregiver Plus dialog with Play Store link instead of paywall or unlock',
      (tester) async {
        final cabinet = CabinetProvider(
          storageService: _FakeStorage(),
          apiService: _FakeApi(),
          notificationService: _FakeNotifs(),
        );
        final sub = _FakeSubscriptionService(
          initialPlus: false,
          supported: false,
        );

        await tester.pumpWidget(_buildHost(cabinet: cabinet, sub: sub));
        await tester.pumpAndSettle();

        await tester.tap(find.text('Open Switcher'));
        await tester.pumpAndSettle();

        await tester.tap(
          find.text('Add Patient / Family Cabinet (Caregiver Plus)'),
        );
        await tester.pumpAndSettle();

        expect(sub.presentPaywallCalls, 0);
        expect(find.text('Add Patient Cabinet'), findsNothing);
        expect(cabinet.cabinets.length, 1);

        expect(
          find.text(
            'Managing multiple family cabinets is part of Caregiver Plus, available in the Android app.',
          ),
          findsOneWidget,
        );
        expect(find.text('Get on Google Play'), findsOneWidget);
        expect(find.textContaining('App Store'), findsNothing);

        final playLink = tester.widget<Link>(find.byType(Link));
        expect(playLink.uri.toString(), PartnerLinks.playStoreUrl);
      },
    );
  });
}
