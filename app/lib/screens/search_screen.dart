import 'dart:async';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../models/drug.dart';
import '../providers/cabinet_provider.dart';
import '../services/api_service.dart';
import '../widgets/add_supplement_sheet.dart';
import '../widgets/refill_setup_sheet.dart';
import 'drug_detail_screen.dart';
import '../theme/type_scale.dart';

class SearchScreen extends StatefulWidget {
  final bool embedded;
  final String? initialQuery;

  /// Tests pass a fake to control response timing; the app uses the configured server.
  final ApiService? api;

  const SearchScreen({super.key, this.embedded = false, this.initialQuery, this.api});

  @override
  State<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends State<SearchScreen> {
  final TextEditingController _controller = TextEditingController();
  Timer? _debounce;
  List<Drug> _allCatalogDrugs = [];
  List<Drug> _filteredDrugs = [];
  bool _isLoading = true;
  bool _isLiveSearching = false;
  int _liveSearchSeq = 0;
  String? _liveSearchNote;
  String? _errorMessage;

  @override
  void initState() {
    super.initState();
    if (widget.initialQuery != null && widget.initialQuery!.trim().isNotEmpty) {
      _controller.text = widget.initialQuery!.trim();
    }
    _fetchCatalog();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    super.dispose();
  }

  Future<void> _fetchCatalog() async {
    setState(() {
      _isLoading = true;
      _errorMessage = null;
    });

    try {
      final provider = context.read<CabinetProvider>();
      final api = widget.api ?? ApiService(baseUrl: provider.serverUrl);
      final drugs = await api.getDrugs(limit: 300);
      if (!mounted) return;
      setState(() {
        _allCatalogDrugs = drugs;
        _filteredDrugs = drugs;
        _isLoading = false;
      });
      if (_controller.text.trim().isNotEmpty) {
        _onSearchChanged(_controller.text);
      }
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage = 'Could not reach server at ${context.read<CabinetProvider>().serverUrl}. Ensure backend is running.';
        _isLoading = false;
      });
    }
  }

  List<Drug> _localMatches(String q) {
    return _allCatalogDrugs.where((d) {
      final b = d.brandName?.toLowerCase() ?? '';
      final g = d.genericName.toLowerCase();
      final r = d.rxcui.toLowerCase();
      return b.contains(q) || g.contains(q) || r.contains(q);
    }).toList();
  }

  /// Puts the plain generic first when someone types a generic name (what's on most
  /// pharmacy labels), then exact/prefix name matches, then everything else.
  List<Drug> _rank(List<Drug> drugs, String q) {
    int score(Drug d) {
      final b = d.brandName?.toLowerCase() ?? '';
      final g = d.genericName.toLowerCase();
      if (d.isUnbrandedGeneric && g.startsWith(q)) return 0;
      if (b == q || g == q) return 1;
      if (b.startsWith(q) || g.startsWith(q)) return 2;
      return 3;
    }

    final indexed = drugs.asMap().entries.toList()
      ..sort((x, y) {
        final c = score(x.value).compareTo(score(y.value));
        return c != 0 ? c : x.key.compareTo(y.key); // stable
      });
    return [for (final e in indexed) e.value];
  }

  void _onSearchChanged(String rawQuery) {
    _debounce?.cancel();
    // Invalidate any database search still in flight: its results belong to older text
    // and must never replace the list for what's typed now.
    _liveSearchSeq++;
    final query = rawQuery.trim();

    if (query.isEmpty) {
      setState(() {
        _filteredDrugs = _allCatalogDrugs;
        _isLiveSearching = false;
        _liveSearchNote = null;
      });
      return;
    }

    final q = query.toLowerCase();
    final localMatches = _rank(_localMatches(q), q);

    setState(() {
      _filteredDrugs = localMatches;
      _isLiveSearching = false;
      _liveSearchNote = null;
    });

    if (query.length < 3) return;
    if (localMatches.isEmpty) {
      // Nothing local: search official FDA/RxNorm databases after a short pause
      _debounce = Timer(const Duration(milliseconds: 900), () {
        _searchLiveFederalDatabases(query);
      });
    } else if (query.length >= 4 &&
        !localMatches.any((d) => d.isUnbrandedGeneric) &&
        localMatches.any((d) => d.genericName.toLowerCase().contains(q))) {
      // Only brand entries matched a generic name (e.g. "lisinopril" -> Prinivil, Zestril):
      // quietly look up the plain generic too and merge it in at the top.
      _debounce = Timer(const Duration(milliseconds: 900), () {
        _searchLiveFederalDatabases(query, background: true);
      });
    }
  }

  Future<void> _searchLiveFederalDatabases(
    String query, {
    bool autoOpenFirst = false,
    String? autoOpenStrength,
    bool background = false,
  }) async {
    _debounce?.cancel();
    final trimmed = query.trim();
    if (trimmed.length < 3) return;

    // Each search (and each keystroke, see _onSearchChanged) bumps the sequence, so only
    // the newest request may update the list.
    final reqId = ++_liveSearchSeq;
    bool isStale() =>
        !mounted || reqId != _liveSearchSeq || _controller.text.trim() != trimmed;

    if (!background) {
      setState(() {
        _isLiveSearching = true;
        _liveSearchNote = null;
      });
    }

    try {
      final provider = context.read<CabinetProvider>();
      final api = widget.api ?? ApiService(baseUrl: provider.serverUrl);
      final results = await api.getDrugs(query: trimmed, limit: 25);

      if (isStale()) return;
      if (background) {
        final q = trimmed.toLowerCase();
        final merged = [
          ..._filteredDrugs,
          for (final d in results)
            if (!_filteredDrugs.any((e) => e.rxcui == d.rxcui)) d,
        ];
        setState(() => _filteredDrugs = _rank(merged, q));
        return;
      }
      if (results.isNotEmpty) {
        // Merge newly discovered canonical drug(s) into local catalog list without duplicates
        final updatedCatalog = List<Drug>.from(_allCatalogDrugs);
        for (final d in results) {
          if (!updatedCatalog.any((existing) => existing.rxcui == d.rxcui)) {
            updatedCatalog.add(d);
          }
        }
        updatedCatalog.sort((a, b) => a.displayName.toLowerCase().compareTo(b.displayName.toLowerCase()));

        setState(() {
          _allCatalogDrugs = updatedCatalog;
          _filteredDrugs = results;
          _isLiveSearching = false;
          _liveSearchNote = 'Sourced from public FDA, RxNorm & CMS datasets.';
        });

        if (autoOpenFirst && mounted) {
          Navigator.of(context).push(
            MaterialPageRoute(
              builder: (_) => DrugDetailScreen(
                drug: results.first,
                initialStrength: autoOpenStrength,
              ),
            ),
          );
        }
      } else {
        setState(() {
          _isLiveSearching = false;
          _liveSearchNote = 'No public FDA medication record matched "$trimmed". Check spelling and try the brand or generic name.';
        });
      }
    } catch (_) {
      if (isStale() || background) return;
      setState(() {
        _isLiveSearching = false;
        _liveSearchNote = 'Could not reach public medication databases right now. Please try again.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final cabinetProvider = context.watch<CabinetProvider>();

    return Scaffold(
      appBar: AppBar(
        automaticallyImplyLeading: !widget.embedded,
        title: const Text('Add Medication to Cabinet'),
        elevation: 0,
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
            child: TextField(
              controller: _controller,
              onChanged: _onSearchChanged,
              onSubmitted: _searchLiveFederalDatabases,
              textInputAction: TextInputAction.search,
              decoration: InputDecoration(
                hintText: 'Type any U.S. brand or generic medicine...',
                prefixIcon: const Icon(Icons.search),
                suffixIcon: _controller.text.isNotEmpty
                    ? IconButton(
                        icon: const Icon(Icons.clear),
                        tooltip: 'Clear search',
                        onPressed: () {
                          _controller.clear();
                          _onSearchChanged('');
                        },
                      )
                    : null,
                filled: true,
                fillColor: Theme.of(context).brightness == Brightness.dark
                    ? Colors.grey.shade900
                    : Colors.grey.shade100,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(14),
                  borderSide: BorderSide.none,
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: SizedBox(
              width: double.infinity,
              height: 44,
              child: OutlinedButton.icon(
                onPressed: () async {
                  final added = await AddSupplementSheet.show(
                    context,
                    initialName: _controller.text.trim().isNotEmpty ? _controller.text.trim() : null,
                  );
                  if (added != null && context.mounted) {
                    ScaffoldMessenger.of(context).showSnackBar(
                      SnackBar(
                        content: Text('${added.name} added to OTC & Supplements'),
                        behavior: SnackBarBehavior.floating,
                      ),
                    );
                  }
                },
                icon: const Icon(Icons.spa_outlined, size: 18),
                label: const Text('Add OTC / Supplement (Vitamins, etc.)'),
              ),
            ),
          ),
          if (_liveSearchNote != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
              child: Row(
                children: [
                  Icon(Icons.verified_outlined, size: 16, color: Theme.of(context).colorScheme.primary),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      _liveSearchNote!,
                      // Theme primary keeps contrast in dark mode too (teal.shade800 did not).
                      style: TextStyle(fontSize: TypeScale.sm, color: Theme.of(context).colorScheme.primary),
                    ),
                  ),
                ],
              ),
            ),
          Expanded(
            child: _buildBody(cabinetProvider),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(CabinetProvider cabinet) {
    if (_isLoading) {
      return const Center(child: CircularProgressIndicator());
    }

    if (_errorMessage != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.cloud_off, size: 48, color: Colors.grey.shade400),
              const SizedBox(height: 12),
              Text(
                _errorMessage!,
                textAlign: TextAlign.center,
                style: TextStyle(color: Colors.grey.shade700),
              ),
              const SizedBox(height: 16),
              ElevatedButton.icon(
                onPressed: _fetchCatalog,
                icon: const Icon(Icons.refresh),
                label: const Text('Retry Connection'),
              ),
            ],
          ),
        ),
      );
    }

    if (_isLiveSearching) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const CircularProgressIndicator(),
              const SizedBox(height: 16),
              Text(
                'Searching official FDA, RxNorm & CMS databases...',
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 6),
              Text(
                'Cross-referencing generic approvals, active NDCs, and pharmacy pricing.',
                textAlign: TextAlign.center,
                style: TextStyle(color: Colors.grey.shade600),
              ),
            ],
          ),
        ),
      );
    }

    if (_filteredDrugs.isEmpty) {
      final query = _controller.text.trim();
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.medication_outlined, size: 52, color: Colors.grey.shade400),
              const SizedBox(height: 12),
              Text(
                'No local match for "$query".',
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.titleMedium,
              ),
              if (query.length >= 3) ...[
                const SizedBox(height: 14),
                SizedBox(
                  height: 48,
                  child: FilledButton.icon(
                    onPressed: () => _searchLiveFederalDatabases(query),
                    icon: const Icon(Icons.travel_explore),
                    label: Text('Search Official FDA Databases for "$query"'),
                  ),
                ),
              ],
              if (query.isNotEmpty) ...[
                const SizedBox(height: 10),
                OutlinedButton.icon(
                  onPressed: () async {
                    final added = await AddSupplementSheet.show(context, initialName: query);
                    if (added != null && mounted) {
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(content: Text('${added.name} added to OTC & Supplements')),
                      );
                    }
                  },
                  icon: const Icon(Icons.spa_outlined, size: 18),
                  label: Text('Add "$query" as OTC / Supplement'),
                ),
              ],
            ],
          ),
        ),
      );
    }

    return ListView.separated(
      itemCount: _filteredDrugs.length,
      separatorBuilder: (_, _) => const Divider(height: 1),
      itemBuilder: (context, index) {
        final drug = _filteredDrugs[index];
        final watched = cabinet.isWatched(drug.rxcui);

        return ListTile(
          contentPadding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
          onTap: () {
            Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => DrugDetailScreen(drug: drug)),
            );
          },
          title: Text(
            drug.displayName,
            style: const TextStyle(fontWeight: FontWeight.bold, fontSize: TypeScale.lg),
          ),
          subtitle: Text(
            '${drug.subtitle}  •  Tap to view details',
            style: TextStyle(color: Theme.of(context).colorScheme.onSurfaceVariant, fontSize: TypeScale.sm),
          ),
          trailing: watched
              ? Chip(
                  label: const Text('In cabinet', style: TextStyle(fontSize: TypeScale.xs, fontWeight: FontWeight.bold)),
                  backgroundColor: Colors.teal.shade50,
                  side: BorderSide(color: Colors.teal.shade300),
                )
              : FilledButton.tonalIcon(
                  // Same word as everywhere else. Add first; refill tracking is an
                  // optional next step offered in the confirmation.
                  onPressed: () async {
                    await cabinet.addDrug(drug);
                    if (!context.mounted) return;
                    showAddedSnackBar(context, drug);
                  },
                  icon: const Icon(Icons.add, size: 18),
                  label: const Text('Add'),
                ),
        );
      },
    );
  }
}
