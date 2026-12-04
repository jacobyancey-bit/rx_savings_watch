import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:rx_savings_watch/services/api_service.dart';

void main() {
  group('ApiService.recordPartnerClick', () {
    test('sends only the partner id to /api/partners/click', () async {
      final requests = <http.Request>[];
      await http.runWithClient(
        () => ApiService(baseUrl: 'https://example.test').recordPartnerClick('goodrx'),
        () => MockClient((req) async {
          requests.add(req);
          return http.Response('{"recorded":true}', 200);
        }),
      );

      expect(requests, hasLength(1));
      final req = requests.single;
      expect(req.method, 'POST');
      expect(req.url.toString(), 'https://example.test/api/partners/click');
      expect(req.url.query, isEmpty, reason: 'no data in the URL');
      expect(jsonDecode(req.body), {'partner_id': 'goodrx'}, reason: 'partner id only, no drug or user data');
    });

    test('every tracked id matches the server allowlist and unknown ids send nothing', () async {
      expect(ApiService.trackedPartnerClickIds, {
        'cost_plus_drugs',
        'amazon_pharmacy',
        'goodrx',
        'singlecare',
        'manufacturer_savings',
        'patient_assistance',
        'medicare_extra_help',
      });

      var calls = 0;
      await http.runWithClient(
        () async {
          final api = ApiService(baseUrl: 'https://example.test');
          await api.recordPartnerClick('');
          await api.recordPartnerClick('some_new_partner');
          await api.recordPartnerClick('atorvastatin');
        },
        () => MockClient((_) async {
          calls++;
          return http.Response('', 200);
        }),
      );
      expect(calls, 0);
    });

    test('network failures and server errors are swallowed', () async {
      await http.runWithClient(
        () => ApiService(baseUrl: 'https://example.test').recordPartnerClick('singlecare'),
        () => MockClient((_) async => throw http.ClientException('offline')),
      );
      await http.runWithClient(
        () => ApiService(baseUrl: 'https://example.test').recordPartnerClick('singlecare'),
        () => MockClient((_) async => http.Response('bad', 500)),
      );
    });
  });
}
