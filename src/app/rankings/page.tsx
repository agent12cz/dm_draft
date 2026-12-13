"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { PageContainer } from "@/components/PageContainer";
import { Card } from "@/components/Card";
import { TeamLogo } from "@/components/TeamLogo";
import { useAuth } from "@/components/AuthProvider";
import { getFirebaseClient } from "@/lib/firebase";
import { callFirestoreWorker } from "@/lib/firestoreWorker";
import type { DraftItem } from "@/lib/snakeDraft";
import {
  createSportRankingKey,
  ensureAllTeamsInOrder,
  filterRankingsBySport,
  type TeamRankingRecord,
} from "@/lib/rankings";
import { getProductSeasons, getProductSport, productSports, type ProductSport } from "@/lib/products";
import { getTeamsForSport } from "@/lib/sportsTeams";
import AuthGuard from "@/app/auth-guard";

type Product = {
  id: string;
  name: string;
  season: string;
  defaultPrice: number;
  currency: "CZK";
  active: boolean;
  imageUrl?: string;
  sport: ProductSport;
};

type RankingOwner = {
  uid: string;
  displayName: string;
  email: string;
  role: string;
};

function RankingsPageContent() {
  const { isSuperadmin, profile } = useAuth();
  const [selectedSport, setSelectedSport] = useState<ProductSport>("NHL");
  const [selectedSeason, setSelectedSeason] = useState("all");
  const [selectedOwnerUid, setSelectedOwnerUid] = useState("default");
  const activeOwnerUid = isSuperadmin ? selectedOwnerUid : profile?.uid ?? "";
  const [organizers, setOrganizers] = useState<RankingOwner[]>([]);
  const [rankings, setRankings] = useState<TeamRankingRecord[]>([]);
  const [defaultRankings, setDefaultRankings] = useState<TeamRankingRecord[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [currentTeamOrder, setCurrentTeamOrder] = useState<string[]>(() =>
    getTeamsForSport("NHL").map((item) => item.id),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Editor state
  const [isEditing, setIsEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null); // productKey if editing existing
  const [seriesInput, setSeriesInput] = useState("");
  const [seasonInput, setSeasonInput] = useState("");
  const allTeams = useMemo(() => getTeamsForSport(selectedSport), [selectedSport]);
  const [copySourceId, setCopySourceId] = useState<string>("");

  // Drag & drop state
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const loadSequenceRef = useRef(0);

  const loadData = useCallback(async () => {
    const requestId = ++loadSequenceRef.current;
    setIsLoading(true);
    setError(null);

    try {
      const { db, firestoreApi } = await getFirebaseClient();

      // Load products
      const productsSnapshot = await firestoreApi.getDocs(firestoreApi.collection(db, "products"));
      if (requestId !== loadSequenceRef.current) return;
      const loadedProducts = productsSnapshot.docs
        .map((doc) => {
          const data = doc.data();
          const sport = getProductSport(data.sport);
          if (!sport) return null;
          return {
            id: doc.id,
            ...(data as Omit<Product, "id" | "sport">),
            sport,
          } as Product;
        })
        .filter((product): product is Product => product !== null);
      setProducts(loadedProducts);

      const ownerRequest = activeOwnerUid === "default"
        ? {}
        : isSuperadmin ? { targetUid: activeOwnerUid } : {};
      const rankingData = await callFirestoreWorker<{
        defaults: TeamRankingRecord[];
        overrides: Array<TeamRankingRecord & { productId: string }>;
      }>("ranking.list", ownerRequest);
      if (requestId !== loadSequenceRef.current) return;
      const normalizeRanking = (ranking: TeamRankingRecord): TeamRankingRecord | null => {
        const sport = getProductSport(ranking.sport);
        if (!sport) return null;
        return {
          ...ranking,
          sport,
          teamOrder: ensureAllTeamsInOrder(ranking.teamOrder, getTeamsForSport(sport)),
        };
      };
      const loadedDefaults = rankingData.defaults
        .map(normalizeRanking)
        .filter((ranking): ranking is TeamRankingRecord => ranking !== null);
      const loadedRankings = (activeOwnerUid === "default"
        ? loadedDefaults
        : rankingData.overrides)
        .map(normalizeRanking)
        .filter((ranking): ranking is TeamRankingRecord => ranking !== null);

      // Sort alphabetically by series and season
      loadedRankings.sort((a, b) => {
        const seriesCmp = a.series.localeCompare(b.series, "cs", { sensitivity: "base" });
        if (seriesCmp !== 0) return seriesCmp;
        return a.season.localeCompare(b.season, "cs", { sensitivity: "base" });
      });

      setRankings(loadedRankings);
      setDefaultRankings(loadedDefaults);
      if (isSuperadmin) {
        const result = await callFirestoreWorker<{ users: RankingOwner[] }>("users.list");
        if (requestId !== loadSequenceRef.current) return;
        setOrganizers(result.users.filter((managedUser) => managedUser.role === "organizer"));
      }
    } catch (loadError) {
      if (requestId !== loadSequenceRef.current) return;
      console.error(loadError);
      setError("Nepodařilo se načíst žebříčky a produkty z Firestore.");
    } finally {
      if (requestId === loadSequenceRef.current) setIsLoading(false);
    }
  }, [activeOwnerUid, isSuperadmin]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => void loadData(), 0);
    return () => {
      window.clearTimeout(timeoutId);
      loadSequenceRef.current += 1;
    };
  }, [loadData]);

  const currentProductKey = useMemo(
    () => createSportRankingKey(selectedSport, seriesInput, seasonInput),
    [selectedSport, seriesInput, seasonInput],
  );

  const teamLookup = useMemo(() => {
    const map = new Map<string, DraftItem>();
    for (const team of allTeams) {
      map.set(team.id, team);
    }
    return map;
  }, [allTeams]);

  const sportRankings = useMemo(
    () => filterRankingsBySport(rankings, selectedSport),
    [rankings, selectedSport],
  );

  const sportProducts = useMemo(
    () => products.filter((product) => product.sport === selectedSport),
    [products, selectedSport],
  );
  const seasons = useMemo(() => getProductSeasons(sportProducts), [sportProducts]);
  const seasonProducts = useMemo(
    () => selectedSeason === "all"
      ? sportProducts
      : sportProducts.filter((product) => product.season.trim() === selectedSeason),
    [selectedSeason, sportProducts],
  );
  const seasonRankings = useMemo(
    () => selectedSeason === "all"
      ? sportRankings
      : sportRankings.filter((ranking) => ranking.season.trim() === selectedSeason),
    [selectedSeason, sportRankings],
  );

  const sportProductsWithRankingStatus = useMemo(() => {
    return seasonProducts.map((product) => {
      const key = createSportRankingKey(selectedSport, product.name, product.season);
      const defaultRanking = defaultRankings.find((ranking) => ranking.id === key);
      const existingRanking = activeOwnerUid === "default"
        ? defaultRanking ?? null
        : sportRankings.find((ranking) => ranking.productId === product.id) ?? null;
      return {
        product,
        key,
        defaultRanking: defaultRanking ?? null,
        hasRanking: Boolean(existingRanking),
        ranking: existingRanking ?? null,
      };
    });
  }, [activeOwnerUid, defaultRankings, seasonProducts, sportRankings, selectedSport]);

  function handleStartCreateNew(prefillSeries = "", prefillSeason = "") {
    setEditingId(null);
    setEditingProductId(null);
    setSeriesInput(prefillSeries);
    setSeasonInput(prefillSeason);
    setCurrentTeamOrder(allTeams.map((item) => item.id));
    setCopySourceId("");
    setError(null);
    setSuccessMessage(null);
    setIsEditing(true);
  }

  function handleStartEdit(ranking: TeamRankingRecord) {
    setEditingId(ranking.id);
    setEditingProductId(ranking.productId ?? null);
    setSeriesInput(ranking.series);
    setSeasonInput(ranking.season);
    setCurrentTeamOrder(ensureAllTeamsInOrder(ranking.teamOrder, allTeams));
    setCopySourceId("");
    setError(null);
    setSuccessMessage(null);
    setIsEditing(true);
  }

  function handleStartProductEdit(product: Product, ranking: TeamRankingRecord | null) {
    setEditingId(ranking?.id ?? null);
    setEditingProductId(product.id);
    setSeriesInput(product.name);
    setSeasonInput(product.season);
    setCurrentTeamOrder(
      ensureAllTeamsInOrder(
        ranking?.teamOrder ?? defaultRankings.find((item) => item.id === createSportRankingKey(
          product.sport,
          product.name,
          product.season,
        ))?.teamOrder,
        getTeamsForSport(product.sport),
      ),
    );
    setCopySourceId("");
    setError(null);
    setSuccessMessage(null);
    setIsEditing(true);
  }

  function handleCopyOrderFrom(sourceId: string) {
    if (!sourceId) return;
    const source = sportRankings.find((r) => r.id === sourceId);
    if (source) {
      setCurrentTeamOrder(ensureAllTeamsInOrder(source.teamOrder, allTeams));
      setSuccessMessage(`Pořadí ${source.teamOrder.length} týmů bylo zkopírováno ze žebříčku „${source.series} ${source.season}“.`);
    }
  }

  function handleMove(index: number, direction: "up" | "down") {
    const targetIndex = direction === "up" ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= currentTeamOrder.length) {
      return;
    }

    const nextOrder = [...currentTeamOrder];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIndex, 0, moved);
    setCurrentTeamOrder(nextOrder);
  }

  function handleDrop(fromIndex: number, toIndex: number) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= currentTeamOrder.length || toIndex >= currentTeamOrder.length) {
      return;
    }

    const nextOrder = [...currentTeamOrder];
    const [moved] = nextOrder.splice(fromIndex, 1);
    nextOrder.splice(toIndex, 0, moved);
    setCurrentTeamOrder(nextOrder);
  }

  function handleApplyPreset(preset: "default" | "alphabetical" | "reverse") {
    if (preset === "default") {
      setCurrentTeamOrder(allTeams.map((item) => item.id));
    } else if (preset === "alphabetical") {
      const sorted = [...allTeams].sort((a, b) =>
        a.name.localeCompare(b.name, "cs", { sensitivity: "base" }),
      );
      setCurrentTeamOrder(sorted.map((item) => item.id));
    } else if (preset === "reverse") {
      setCurrentTeamOrder([...currentTeamOrder].reverse());
    }
  }

  async function handleSaveRanking() {
    const selectedProduct = editingProductId
      ? products.find((product) => product.id === editingProductId)
      : undefined;
    const isOrganizerRanking = activeOwnerUid !== "default";
    const cleanSeries = (selectedProduct?.name ?? seriesInput).trim();
    const cleanSeason = (selectedProduct?.season ?? seasonInput).trim();

    if (!cleanSeries || !cleanSeason) {
      setError("Vyplňte prosím název série a ročník produktu.");
      return;
    }
    if (isOrganizerRanking && !selectedProduct) {
      setError("Vyberte existující box pro vytvoření individuálního žebříčku.");
      return;
    }

    const rankingSport = selectedProduct?.sport ?? selectedSport;
    const rankingTeams = getTeamsForSport(rankingSport);
    const rankingKey = createSportRankingKey(rankingSport, cleanSeries, cleanSeason);
    const finalOrder = ensureAllTeamsInOrder(currentTeamOrder, rankingTeams);
    const conflictingRanking = sportRankings.find((ranking) =>
      isOrganizerRanking
        ? ranking.productId === selectedProduct?.id
        : ranking.id === rankingKey,
    );
    if (conflictingRanking && editingId !== conflictingRanking.id) {
      setError("Žebříček pro tento box už existuje. Otevřete jej přes Upravit.");
      return;
    }

    setIsSaving(true);
    setError(null);
    setSuccessMessage(null);

    try {
      if (isOrganizerRanking && selectedProduct) {
        await callFirestoreWorker("ranking.save", {
          scope: "organizer",
          ...(isSuperadmin ? { targetUid: activeOwnerUid } : {}),
          productId: selectedProduct.id,
          teamOrder: finalOrder,
        });
      } else {
        await callFirestoreWorker("ranking.save", {
          scope: "default",
          productKey: rankingKey,
          rankingId: editingId === rankingKey ? editingId : undefined,
          sport: rankingSport,
          series: cleanSeries,
          season: cleanSeason,
          teamOrder: finalOrder,
        });
      }

      setSuccessMessage(`Žebříček ${rankingSport} pro „${cleanSeries} ${cleanSeason}“ byl úspěšně uložen.`);
      setIsEditing(false);
      setEditingProductId(null);
      await loadData();
    } catch (saveError) {
      console.error(saveError);
      setError("Nepodařilo se uložit žebříček do Firestore.");
    } finally {
      setIsSaving(false);
    }
  }

  async function handleDeleteRanking(ranking: TeamRankingRecord) {
    if (!window.confirm(`Opravdu chcete smazat žebříček pro „${ranking.series} ${ranking.season}“?`)) {
      return;
    }

    try {
      await callFirestoreWorker("ranking.delete", { rankingId: ranking.id });
      setSuccessMessage(`Žebříček „${ranking.series} ${ranking.season}“ byl smazán.`);
      await loadData();
    } catch (deleteErr) {
      console.error(deleteErr);
      setError("Nepodařilo se smazat žebříček.");
    }
  }

  async function handleResetRanking(product: Product) {
    if (!window.confirm(
      `Obnovit vlastní pořadí boxu „${product.name} ${product.season}“ podle aktuálního výchozího žebříčku?`,
    )) return;

    try {
      await callFirestoreWorker("ranking.reset", {
        productId: product.id,
        ...(isSuperadmin ? { targetUid: activeOwnerUid } : {}),
      });
      setSuccessMessage(`Vlastní pořadí boxu „${product.name} ${product.season}“ bylo odstraněno.`);
      await loadData();
    } catch (resetError) {
      console.error(resetError);
      setError("Nepodařilo se obnovit výchozí žebříček.");
    }
  }
  return (
    <div className="min-h-screen text-slate-100">
      <Navbar />

      <PageContainer className="py-6 lg:py-8">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
          {/* Header */}
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div>
              <div className="flex items-center gap-2.5">
                <span className="rounded-full border border-[#18C964]/30 bg-[#18C964]/10 px-3 py-1 text-xs font-bold uppercase tracking-[0.25em] text-[#8ef0b5]">
                  Administrace
                </span>
                <span className="text-xs text-slate-400">{selectedSport} Attractiveness Rankings</span>
              </div>
              <h1 className="mt-2 text-2xl font-black tracking-tight text-white sm:text-3xl">
                Žebříčky atraktivity týmů {selectedSport}
              </h1>
              <p className="mt-1 text-sm text-slate-400">
                Každá série a ročník boxu má vlastní pořadí atraktivity týmů.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                {isSuperadmin ? (
                  <label className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-400">
                    Zobrazený žebříček
                    <select
                      value={selectedOwnerUid}
                      onChange={(event) => {
                        setIsEditing(false);
                        setEditingId(null);
                        setEditingProductId(null);
                        setSelectedOwnerUid(event.target.value);
                      }}
                      className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-[#18C964]"
                    >
                      <option value="default">Výchozí (superadmin)</option>
                      {organizers.map((organizer) => (
                        <option key={organizer.uid} value={organizer.uid}>
                          {organizer.displayName || organizer.email}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <span className="rounded-full border border-blue-500/30 bg-blue-500/10 px-3 py-1 text-xs font-bold text-blue-200">
                    Váš individuální žebříček · výchozí pořadí se použije jako fallback
                  </span>
                )}
                {activeOwnerUid !== "default" && (
                  <span className="rounded-full border border-blue-500/30 bg-blue-500/10 px-3 py-1 text-xs font-bold text-blue-200">
                    {isSuperadmin ? "Individuální žebříček organizátora" : "Vaše individuální pořadí"}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <Link
                href="/products"
                className="rounded-2xl border border-slate-800 bg-slate-900/80 px-4 py-2.5 text-xs font-bold text-slate-300 transition hover:bg-slate-800"
              >
                📦 Spravovat boxy
              </Link>
              {!isEditing && activeOwnerUid === "default" && (
                <button
                  type="button"
                  onClick={() => handleStartCreateNew()}
                  className="rounded-2xl bg-gradient-to-r from-[#18C964] to-[#13b15a] px-5 py-2.5 text-xs font-black uppercase tracking-wider text-slate-950 shadow-lg shadow-emerald-950/40 transition hover:brightness-110 active:scale-95"
                >
                  + Nový žebříček
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-2" role="tablist" aria-label="Sport">
            {productSports.map((sport) => (
              <button
                key={sport}
                type="button"
                role="tab"
                id={`rankings-tab-${sport.toLowerCase()}`}
                aria-selected={selectedSport === sport}
                aria-controls="rankings-panel"
                disabled={isEditing}
                onClick={() => {
                  setSelectedSport(sport);
                  setSelectedSeason("all");
                  setError(null);
                  setSuccessMessage(null);
                }}
                className={`rounded-xl border px-4 py-2 text-sm font-bold transition ${
                  selectedSport === sport
                    ? "border-[#18C964]/50 bg-[#18C964]/15 text-[#8ef0b5]"
                    : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-white"
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                {sport}
              </button>
            ))}
          </div>

          <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
            <div className="flex w-max min-w-full gap-2 pb-1" role="tablist" aria-label="Sezóna">
              <button
                type="button"
                role="tab"
                id="rankings-season-tab-all"
                aria-selected={selectedSeason === "all"}
                aria-controls="rankings-panel"
                disabled={isEditing}
                onClick={() => setSelectedSeason("all")}
                className={`shrink-0 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                  selectedSeason === "all"
                    ? "border-[#18C964]/50 bg-[#18C964]/15 text-[#8ef0b5]"
                    : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-white"
                } disabled:cursor-not-allowed disabled:opacity-60`}
              >
                Všechny sezóny
              </button>
              {seasons.map((season, index) => (
                <button
                  key={season}
                  type="button"
                  role="tab"
                  id={`rankings-season-tab-${index}`}
                  aria-selected={selectedSeason === season}
                  aria-controls="rankings-panel"
                  disabled={isEditing}
                  onClick={() => setSelectedSeason(season)}
                  className={`shrink-0 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                    selectedSeason === season
                      ? "border-[#18C964]/50 bg-[#18C964]/15 text-[#8ef0b5]"
                      : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-white"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  {season}
                </button>
              ))}
            </div>
          </div>

          {/* Feedback messages */}
          {error && (
            <div className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
              {error}
            </div>
          )}
          {successMessage && (
            <div className="rounded-2xl border border-[#18C964]/40 bg-[#18C964]/10 px-4 py-3 text-sm text-[#8ef0b5]">
              {successMessage}
            </div>
          )}

          {/* EDITOR VIEW */}
          {isEditing ? (
            <div id="rankings-panel" role="tabpanel" aria-labelledby={`rankings-tab-${selectedSport.toLowerCase()}`}>
              <Card className="space-y-6 border border-[#18C964]/30 bg-slate-900/95 p-6 shadow-2xl backdrop-blur-md sm:p-8">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-5">
                <div>
                  <span className="text-xs font-bold uppercase tracking-widest text-[#8ef0b5]">
                    {editingId ? "Úprava žebříčku" : "Nový žebříček"}
                  </span>
                  <h2 className="mt-1 text-xl font-black text-white sm:text-2xl">
                    {seriesInput && seasonInput ? `${seriesInput} – ${seasonInput}` : "Zadejte sérii a ročník"}
                  </h2>
                  <p className="mt-1 text-xs text-slate-400">
                    Unikátní identifikátor produktu:{" "}
                    <code className="rounded bg-slate-950 px-2 py-0.5 font-mono text-emerald-400">
                      {currentProductKey || "—"}
                    </code>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsEditing(false);
                      setEditingId(null);
                    }}
                    className="rounded-xl border border-slate-700 bg-slate-950 px-4 py-2 text-xs font-semibold text-slate-300 transition hover:bg-slate-800"
                  >
                    Zrušit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveRanking()}
                    disabled={isSaving}
                    className="rounded-xl bg-[#18C964] px-5 py-2 text-xs font-black uppercase tracking-wider text-slate-950 shadow transition hover:bg-[#13b15a] disabled:opacity-50"
                  >
                    {isSaving ? "Ukládám…" : "Uložit žebříček"}
                  </button>
                </div>
              </div>

              {/* Form inputs */}
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-400">
                    Série / Název produktu *
                  </label>
                  <input
                    type="text"
                    value={seriesInput}
                    onChange={(e) => setSeriesInput(e.target.value)}
                    readOnly={activeOwnerUid !== "default"}
                    placeholder="např. Series One, Ultimate, O-Pee-Chee..."
                    className="mt-1.5 w-full rounded-xl border border-slate-800 bg-slate-950/80 px-3.5 py-2 text-sm text-white placeholder-slate-600 outline-none transition focus:border-[#18C964]"
                  />
                  {activeOwnerUid === "default" && sportProducts.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1 text-[11px] text-slate-500">
                      <span>Rychlý výběr:</span>
                      {sportProducts.slice(0, 4).map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            setSeriesInput(p.name);
                            setSeasonInput(p.season);
                          }}
                          className="text-[#8ef0b5] underline hover:text-white"
                        >
                          {p.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-400">
                    Ročník / Sezóna *
                  </label>
                  <input
                    type="text"
                    value={seasonInput}
                    onChange={(e) => setSeasonInput(e.target.value)}
                    readOnly={activeOwnerUid !== "default"}
                    placeholder="např. 2026/27, 2025/26..."
                    className="mt-1.5 w-full rounded-xl border border-slate-800 bg-slate-950/80 px-3.5 py-2 text-sm text-white placeholder-slate-600 outline-none transition focus:border-[#18C964]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-400">
                    Zkopírovat pořadí z ročníku
                  </label>
                  <div className="mt-1.5 flex gap-2">
                    <select
                      value={copySourceId}
                      onChange={(e) => setCopySourceId(e.target.value)}
                      className="w-full rounded-xl border border-slate-800 bg-slate-950/80 px-3 py-2 text-xs text-white outline-none focus:border-[#18C964]"
                    >
                      <option value="">Vyberte žebříček pro zkopírování...</option>
                      {sportRankings
                        .filter((r) => r.id !== editingId)
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.series} {r.season}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => handleCopyOrderFrom(copySourceId)}
                      disabled={!copySourceId}
                      className="shrink-0 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-bold text-slate-300 transition hover:bg-slate-800 disabled:opacity-40"
                    >
                      Kopírovat
                    </button>
                  </div>
                </div>
              </div>

              {/* Sorting toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800/80 bg-slate-950/60 px-4 py-3 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-bold text-white">Pořadí všech {currentTeamOrder.length} týmů</span>
                  <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300">
                    {currentTeamOrder.length} týmů
                  </span>
                  <span className="text-slate-500">
                    (Přetažením myší nebo šipkami nastavte atraktivitu: #1 = nejatraktivnější)
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-slate-500">Předvolby:</span>
                  <button
                    type="button"
                    onClick={() => handleApplyPreset("default")}
                    className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
                  >
                    Výchozí
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyPreset("alphabetical")}
                    className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
                  >
                    Abecedně
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyPreset("reverse")}
                    className="rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
                  >
                    Obrátit
                  </button>
                </div>
              </div>

              {/* Teams Drag & Drop List */}
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {currentTeamOrder.map((teamId, index) => {
                  const team = teamLookup.get(teamId);
                  const isTopTier = index < 3;
                  const isBottomTier = index >= currentTeamOrder.length - 4;
                  const isDraggingThis = draggedIndex === index;
                  const isDragTarget = dragOverIndex === index;

                  return (
                    <div
                      key={teamId}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", String(index));
                        setDraggedIndex(index);
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (dragOverIndex !== index) {
                          setDragOverIndex(index);
                        }
                      }}
                      onDragLeave={() => {
                        if (dragOverIndex === index) {
                          setDragOverIndex(null);
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const fromIdx = Number(e.dataTransfer.getData("text/plain"));
                        if (!Number.isNaN(fromIdx)) {
                          handleDrop(fromIdx, index);
                        }
                        setDraggedIndex(null);
                        setDragOverIndex(null);
                      }}
                      onDragEnd={() => {
                        setDraggedIndex(null);
                        setDragOverIndex(null);
                      }}
                      className={`group relative flex items-center justify-between gap-2 rounded-2xl border p-2.5 transition-all select-none cursor-grab active:cursor-grabbing ${
                        isDraggingThis
                          ? "opacity-40 border-dashed border-[#18C964]"
                          : isDragTarget
                            ? "border-2 border-[#18C964] bg-emerald-950/40 scale-[1.02]"
                            : isTopTier
                              ? "border-emerald-500/40 bg-emerald-950/20"
                              : isBottomTier
                                ? "border-slate-800/80 bg-slate-950/40 opacity-80"
                                : "border-slate-800 bg-slate-950/70 hover:border-slate-700"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {/* Drag Handle Icon */}
                        <span className="text-slate-600 transition group-hover:text-slate-400">
                          ⋮⋮
                        </span>

                        {/* Rank Badge */}
                        <span
                          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-xs font-black ${
                            index === 0
                              ? "bg-amber-400 text-slate-950 shadow"
                              : index === 1
                                ? "bg-slate-300 text-slate-950 shadow"
                                : index === 2
                                  ? "bg-amber-700 text-white shadow"
                                  : "bg-slate-800 text-slate-300"
                          }`}
                        >
                          {index + 1}
                        </span>

                        {/* Team Logo */}
                        {team ? (
                          <TeamLogo team={team} className="h-7 w-7 shrink-0 object-contain drop-shadow text-[8px]" />
                        ) : null}

                        {/* Team Name */}
                        <span className="truncate text-xs font-bold text-white group-hover:text-[#8ef0b5]">
                          {team?.name || teamId}
                        </span>
                      </div>

                      {/* Up/Down Arrow Controls */}
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMove(index, "up");
                          }}
                          disabled={index === 0}
                          title="Posunout nahoru"
                          className="flex h-6 w-6 items-center justify-center rounded-lg border border-slate-800 bg-slate-900 text-xs text-slate-400 transition hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          ▲
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMove(index, "down");
                          }}
                          disabled={index === currentTeamOrder.length - 1}
                          title="Posunout dolů"
                          className="flex h-6 w-6 items-center justify-center rounded-lg border border-slate-800 bg-slate-900 text-xs text-slate-400 transition hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          ▼
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Bottom Action Bar */}
              <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-5">
                <button
                  type="button"
                  onClick={() => {
                    setIsEditing(false);
                    setEditingId(null);
                  }}
                  className="rounded-xl border border-slate-700 bg-slate-950 px-5 py-2.5 text-xs font-bold text-slate-300 transition hover:bg-slate-800"
                >
                  Zrušit
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveRanking()}
                  disabled={isSaving}
                  className="rounded-xl bg-[#18C964] px-6 py-2.5 text-xs font-black uppercase tracking-wider text-slate-950 shadow-lg transition hover:bg-[#13b15a] disabled:opacity-50"
                >
                  {isSaving ? "Ukládám…" : "Uložit žebříček"}
                </button>
              </div>
              </Card>
            </div>
          ) : null}

          {/* BOXES / PRODUCTS COVERAGE OVERVIEW */}
          {!isEditing && sportProductsWithRankingStatus.length > 0 && (
            <div className="rounded-3xl border border-slate-800/80 bg-slate-900/60 p-5 backdrop-blur-sm sm:p-6">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-white">Stav žebříčků pro evidované boxy</h3>
                  <p className="text-xs text-slate-400">Přehled boxů z katalogu a dostupnost jejich žebříčku</p>
                </div>
              </div>

              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {sportProductsWithRankingStatus.map(({ product, defaultRanking, hasRanking, ranking }) => (
                  <div
                    key={product.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-950/60 p-3.5"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-white">{product.name}</p>
                      <p className="text-xs text-slate-400">{product.season}</p>
                      {activeOwnerUid !== "default" && (
                        <p className={`mt-1 text-[11px] font-semibold ${hasRanking ? "text-blue-300" : "text-slate-500"}`}>
                          {hasRanking
                            ? "Vlastní pořadí organizátora"
                            : defaultRanking
                              ? "Používá aktuální výchozí pořadí"
                              : "Používá dosavadní výchozí pořadí týmů"}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleStartProductEdit(product, ranking)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-bold transition ${
                          hasRanking
                            ? "border-emerald-500/30 bg-emerald-950/40 text-[#8ef0b5] hover:bg-emerald-900/50"
                            : "border-amber-500/30 bg-amber-950/40 text-amber-300 hover:bg-amber-900/50"
                        }`}
                      >
                        {activeOwnerUid === "default"
                          ? hasRanking ? "✓ Upravit" : "+ Vytvořit"
                          : hasRanking ? "Upravit vlastní" : "Vytvořit vlastní"}
                      </button>
                      {activeOwnerUid !== "default" && hasRanking && (
                        <button
                          type="button"
                          onClick={() => void handleResetRanking(product)}
                          className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-800"
                        >
                          Obnovit výchozí
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* SAVED RANKINGS LIST */}
          {!isEditing && (
            <div id="rankings-panel" role="tabpanel" aria-labelledby={`rankings-tab-${selectedSport.toLowerCase()}`} className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-lg font-bold text-white">Uložené žebříčky {selectedSport} ({seasonRankings.length})</h3>
                <span className="text-xs text-slate-500">
                  {activeOwnerUid === "default"
                    ? "Výchozí žebříčky superadmina"
                    : "Individuální žebříčky tohoto organizátora"}
                </span>
              </div>

              {isLoading ? (
                <div className="rounded-2xl border border-slate-800 bg-slate-950/50 p-8 text-center text-sm text-slate-400">
                  Načítám žebříčky...
                </div>
              ) : seasonRankings.length === 0 ? (
                <div className="rounded-3xl border border-dashed border-slate-800 bg-slate-950/40 p-10 text-center">
                  <p className="text-4xl">
  {selectedSport === "NHL" ? "🏒" : selectedSport === "NBA" ? "🏀" : selectedSport === "NFL" ? "🏈" : selectedSport === "MLB" ? "⚾" : "⚽"}
</p>
                  <h4 className="mt-3 text-lg font-bold text-white">Zatím není vytvořen žádný žebříček</h4>
                  <p className="mt-1 text-sm text-slate-400">
                    {activeOwnerUid === "default"
                      ? "Vytvořte první výchozí žebříček atraktivity pro libovolný ročník a sérii boxu."
                      : "Zatím používáte výchozí pořadí. Vlastní žebříček nastavíte u konkrétního boxu výše."}
                  </p>
                  {activeOwnerUid === "default" && (
                    <button
                      type="button"
                      onClick={() => handleStartCreateNew()}
                      className="mt-5 rounded-2xl bg-[#18C964] px-5 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-[#13b15a]"
                    >
                      + Vytvořit první žebříček
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {seasonRankings.map((ranking) => {
                    const topTeams = ranking.teamOrder
                      .slice(0, 5)
                      .map((id) => teamLookup.get(id))
                      .filter(Boolean) as DraftItem[];

                    return (
                      <div
                        key={ranking.id}
                        className="flex flex-col justify-between rounded-3xl border border-slate-800 bg-slate-900/80 p-5 shadow-lg backdrop-blur-sm transition hover:border-slate-700"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="rounded-full border border-slate-700 bg-slate-800/80 px-2.5 py-0.5 text-[11px] font-bold text-slate-300">
                              {ranking.season}
                            </span>
                            <code className="text-[10px] font-mono text-slate-500">
                              {ranking.productKey}
                            </code>
                          </div>

                          <h4 className="mt-2 text-lg font-black text-white">
                            {ranking.series}
                          </h4>
                          {activeOwnerUid !== "default" && (
                            <span className="mt-1 inline-flex rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-0.5 text-[10px] font-bold text-blue-200">
                              Individuální
                            </span>
                          )}

                          {/* Top 5 teams preview */}
                          <div className="mt-3 space-y-1.5 border-t border-slate-800/80 pt-3">
                            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                              Top 5 týmů:
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {topTeams.map((team, idx) => (
                                <div
                                  key={team.id}
                                  className="inline-flex items-center gap-1 rounded-full border border-slate-800 bg-slate-950/80 px-2 py-0.5 text-[11px] text-slate-300"
                                  title={`${idx + 1}. ${team.name}`}
                                >
                                  <span className="font-bold text-[#8ef0b5]">#{idx + 1}</span>
                                  <TeamLogo team={team} className="h-3.5 w-3.5 shrink-0 object-contain text-[5px]" />
                                  <span className="max-w-[70px] truncate">{team.name.split(" ").pop()}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>

                        {/* Card actions */}
                        <div className="mt-5 flex items-center justify-between border-t border-slate-800/70 pt-4">
                          {activeOwnerUid === "default" && (
                            <button
                              type="button"
                              onClick={() => {
                                handleStartCreateNew(ranking.series, "");
                                setCurrentTeamOrder(ranking.teamOrder);
                              }}
                              className="text-xs font-semibold text-slate-400 transition hover:text-white"
                              title="Vytvořit nový ročník se stejným pořadím"
                            >
                              📋 Kopírovat
                            </button>
                          )}

                          <div className="flex items-center gap-2">
                            {activeOwnerUid === "default" ? (
                              <button
                                type="button"
                                onClick={() => void handleDeleteRanking(ranking)}
                                className="rounded-xl border border-red-500/20 bg-red-500/10 px-2.5 py-1.5 text-xs font-semibold text-red-300 transition hover:bg-red-500/20"
                              >
                                Smazat
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  const product = products.find((item) => item.id === ranking.productId);
                                  if (product) void handleResetRanking(product);
                                }}
                                className="rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-800"
                              >
                                Obnovit výchozí
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleStartEdit(ranking)}
                              className="rounded-xl bg-[#18C964] px-4 py-1.5 text-xs font-black uppercase text-slate-950 transition hover:bg-[#13b15a]"
                            >
                              Upravit
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </PageContainer>
    </div>
  );
}

export default function RankingsPage() {
  return (
    <AuthGuard requiredRole="draft-manager">
      <RankingsPageContent />
    </AuthGuard>
  );
}
