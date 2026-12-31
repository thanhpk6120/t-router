"use client";

import { useCallback, useEffect, useState, useRef, useMemo } from "react";
import { Badge, Button, Card, CardSkeleton, Input, Modal, Toggle, ConfirmModal } from "@/shared/components";
import Pagination from "@/shared/components/Pagination";
import { useNotificationStore } from "@/store/notificationStore";
import { errorText } from "@/shared/utils/errorText";
import { filterProxyPools, getVisibleProxyPoolSelection, updateProxyPoolSelection } from "@/shared/utils/proxyPoolSelection";

function maskProxyUrlDisplay(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value || value === "direct") return value;
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return value;
    const auth = parsed.username ? `${parsed.username}:***@` : ":***@";
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return value;
  }
}

function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Never";
  return date.toLocaleString();
}

function formatCompactTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${min}`;
}

function formatLatency(ms) {
  if (ms === null || ms === undefined || ms === "") return "—";
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
  return `${Math.round(n)}ms`;
}

function getLatencyClass(ms) {
  if (ms === null || ms === undefined || ms === "") return "text-text-muted";
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "text-text-muted";
  if (n < 800) return "text-emerald-600 dark:text-emerald-400";
  if (n < 2500) return "text-amber-600 dark:text-amber-400";
  return "text-red-500";
}

function normalizeFormData(data = {}) {
  return {
    name: data.name || "",
    proxyUrl: data.proxyUrl || "",
    rotateLink: data.rotateLink || data.rotateUrl || "",
    noProxy: data.noProxy || "",
    isActive: data.isActive !== false,
    strictProxy: data.strictProxy === true,
    autoRotate: data.autoRotate !== false,
    minIntervalSeconds: data.minIntervalSeconds ?? (data.min_interval_seconds ?? 60),
    maxIntervalSeconds: data.maxIntervalSeconds ?? (data.max_interval_seconds ?? 1800),
    failedIpCacheSize: data.failedIpCacheSize ?? (data.failed_ip_cache_size ?? 10),
  };
}

export default function ProxyPoolsPage() {
  const [proxyPools, setProxyPools] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showFormModal, setShowFormModal] = useState(false);
  const [showBatchImportModal, setShowBatchImportModal] = useState(false);
  const [showVercelModal, setShowVercelModal] = useState(false);
  const [showCloudflareModal, setShowCloudflareModal] = useState(false);
  const [showDenoModal, setShowDenoModal] = useState(false);
  const [showNetlifyModal, setShowNetlifyModal] = useState(false);
  const [showRelayMenu, setShowRelayMenu] = useState(false);
  const [editingProxyPool, setEditingProxyPool] = useState(null);
  const [formData, setFormData] = useState(normalizeFormData());
  const [batchImportText, setBatchImportText] = useState("");
  const [vercelForm, setVercelForm] = useState({ vercelToken: "", projectName: "vercel-relay" });
  const [cloudflareForm, setCloudflareForm] = useState({ accountId: "", apiToken: "", projectName: "cloudflare-relay" });
  const [denoForm, setDenoForm] = useState({ denoToken: "", orgDomain: "", projectName: "" });
  const [netlifyForm, setNetlifyForm] = useState({ netlifyToken: "", projectName: "netlify-relay" });
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [testingId, setTestingId] = useState(null);
  const [rotatingId, setRotatingId] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [sort, setSort] = useState("createdAt");
  const [dir, setDir] = useState("desc");
  const [total, setTotal] = useState(0);
  const [activeCount, setActiveCount] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const [editingRow, setEditingRow] = useState(null);
  const [savingRowId, setSavingRowId] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [healthChecking, setHealthChecking] = useState(false);
  const [healthProgress, setHealthProgress] = useState({ current: 0, total: 0 });
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmState, setConfirmState] = useState(null);
  const relayMenuRef = useRef(null);
  const selectionAnchorRef = useRef(null);
  const notify = useNotificationStore();

  const visiblePools = useMemo(() => filterProxyPools(proxyPools, statusFilter), [proxyPools, statusFilter]);
  const visibleSelectedIds = getVisibleProxyPoolSelection(visiblePools, selectedIds);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (relayMenuRef.current && !relayMenuRef.current.contains(e.target)) {
        setShowRelayMenu(false);
      }
    };
    if (showRelayMenu) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showRelayMenu]);

  const fetchProxyPools = useCallback(async () => {
    try {
      const params = new URLSearchParams({
        includeUsage: "true",
        page: String(page),
        pageSize: String(pageSize),
        sort,
        dir,
      });
      if (appliedSearch) params.set("search", appliedSearch);
      if (statusFilter !== "all") params.set("status", statusFilter);
      const res = await fetch(`/api/proxy-pools?${params}`, { cache: "no-store" });
      const data = await res.json();
      if (res.ok) {
        setProxyPools(data.proxyPools || []);
        setTotal(data.total ?? 0);
        setActiveCount(data.activeCount ?? 0);
        setFailedCount(data.failedCount ?? 0);
        // A delete may have emptied the current page: step back to the last
        // non-empty page instead of showing a blank page.
        const totalPages = Math.max(1, Math.ceil((data.total ?? 0) / (data.pageSize || pageSize)));
        if (page > totalPages) setPage(totalPages);
      }
    } catch (error) {
      console.log("Error fetching proxy pools:", error);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, appliedSearch, statusFilter, sort, dir]);

  useEffect(() => {
    fetchProxyPools();
  }, [fetchProxyPools]);

  // Debounced search: typing only refetches once the user pauses.
  useEffect(() => {
    const t = setTimeout(() => {
      setAppliedSearch(searchQuery.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const resetForm = () => {
    setEditingProxyPool(null);
    setFormData(normalizeFormData());
  };

  const openCreateModal = () => {
    resetForm();
    setShowFormModal(true);
  };

  const openEditModal = (proxyPool) => {
    setEditingProxyPool(proxyPool);
    setFormData(normalizeFormData(proxyPool));
    setShowFormModal(true);
  };

  const closeFormModal = () => {
    setShowFormModal(false);
    resetForm();
  };

  const handleSave = async () => {
    const payload = {
      name: formData.name.trim(),
      proxyUrl: formData.proxyUrl.trim(),
      rotateLink: formData.rotateLink ? formData.rotateLink.trim() : "",
      noProxy: formData.noProxy.trim(),
      isActive: formData.isActive === true,
      strictProxy: formData.strictProxy === true,
      autoRotate: formData.autoRotate === true,
      minIntervalSeconds: Number(formData.minIntervalSeconds || 60),
      maxIntervalSeconds: Number(formData.maxIntervalSeconds || 1800),
      failedIpCacheSize: Number(formData.failedIpCacheSize || 10),
    };
    if (!payload.name || !payload.proxyUrl) return;

    setSaving(true);
    try {
      const isEdit = !!editingProxyPool;
      const res = await fetch(isEdit ? `/api/proxy-pools/${editingProxyPool.id}` : "/api/proxy-pools", {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        await fetchProxyPools();
        closeFormModal();
        notify.success(editingProxyPool ? "Proxy pool updated" : "Proxy pool created");
      } else {
        const data = await res.json();
        notify.error(data.error || "Failed to save proxy pool");
      }
    } catch (error) {
      console.log("Error saving proxy pool:", error);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (proxyPool) => {
    setConfirmState({
      title: "Delete Proxy Pool",
      message: `Delete proxy pool "${proxyPool.name}"?`,
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/proxy-pools/${proxyPool.id}`, { method: "DELETE" });
          if (res.ok) {
            setSelectedIds((prev) => prev.filter((id) => id !== proxyPool.id));
            await fetchProxyPools();
            notify.success("Proxy pool deleted");
            return;
          }

          const data = await res.json();
          if (res.status === 409) {
            notify.warning(`Cannot delete: ${data.boundConnectionCount || 0} connection(s) are still using this pool.`);
          } else {
            notify.error(data.error || "Failed to delete proxy pool");
          }
        } catch (error) {
          console.log("Error deleting proxy pool:", error);
          notify.error("Failed to delete proxy pool");
        }
      }
    });
  };

  const handleTest = async (proxyPoolId) => {
    setTestingId(proxyPoolId);
    try {
      const res = await fetch(`/api/proxy-pools/${proxyPoolId}/test`, { method: "POST" });
      const data = await res.json();

      if (!res.ok) {
        notify.error(data.error || "Failed to test proxy");
        return;
      }

      await fetchProxyPools();
      // The exit IP is the proof that this proxy (not the server's own
      // connection) carried the test request.
      const ipNote = data.exitIp ? ` — exit IP ${data.exitIp}` : (data.exitIpError ? ` — exit IP unknown (${data.exitIpError})` : "");
      notify.success(`${data.ok ? "Proxy test passed" : "Proxy test failed"}${ipNote}`);
    } catch (error) {
      console.log("Error testing proxy pool:", error);
      notify.error("Failed to test proxy");
    } finally {
      setTestingId(null);
    }
  };
  const handleRotate = async (proxyPoolId) => {
    setRotatingId(proxyPoolId);
    try {
      const res = await fetch(`/api/proxy-pools/${proxyPoolId}/rotate`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        notify.error(data.error || "Failed to rotate IP");
        return;
      }
      await fetchProxyPools();
      const respPreview = data.response ? ` (${data.response.slice(0, 100)})` : "";
      notify.success(`IP rotated successfully${respPreview}`);
    } catch (error) {
      console.log("Error rotating proxy IP:", error);
      notify.error("Failed to rotate IP");
    } finally {
      setRotatingId(null);
    }
  };


  const handleToggleActive = async (pool) => {
    const next = !pool.isActive;
    setProxyPools((prev) => prev.map((p) => p.id === pool.id ? { ...p, isActive: next } : p));
    try {
      const res = await fetch(`/api/proxy-pools/${pool.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: next }),
      });
      if (!res.ok) {
        setProxyPools((prev) => prev.map((p) => p.id === pool.id ? { ...p, isActive: pool.isActive } : p));
        notify.error("Failed to update active state");
      }
    } catch (error) {
      console.log("Error toggling active:", error);
      setProxyPools((prev) => prev.map((p) => p.id === pool.id ? { ...p, isActive: pool.isActive } : p));
    }
  };

  const startInlineEdit = (pool) => {
    setEditingRow({
      id: pool.id,
      original: {
        name: pool.name || "",
        proxyUrl: pool.proxyUrl || "",
      },
      name: pool.name || "",
      proxyUrl: pool.proxyUrl || "",
    });
  };

  const cancelInlineEdit = () => setEditingRow(null);

  const saveInlineEdit = async () => {
    if (!editingRow) return;
    const payload = {};
    const { original, id } = editingRow;
    if (editingRow.name.trim() !== original.name) payload.name = editingRow.name.trim();
    if (editingRow.proxyUrl.trim() !== original.proxyUrl.trim()) payload.proxyUrl = editingRow.proxyUrl.trim();
    if (payload.name === "" || (id !== "direct" && payload.proxyUrl === "")) {
      notify.error("Name and proxy URL are required");
      return;
    }
    if (Object.keys(payload).length === 0) {
      setEditingRow(null);
      return;
    }
    setSavingRowId(id);
    try {
      const res = await fetch(`/api/proxy-pools/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        notify.error(data.error || "Failed to update proxy pool");
        return;
      }
      setEditingRow(null);
      await fetchProxyPools();
      notify.success("Proxy pool updated");
    } catch (error) {
      console.log("Error updating proxy pool:", error);
      notify.error("Failed to update proxy pool");
    } finally {
      setSavingRowId(null);
    }
  };

  const toggleSort = (key) => {
    setPage(1);
    if (sort === key) {
      setDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSort(key);
      setDir(key === "name" ? "asc" : "desc");
    }
  };

  const allSelected = visiblePools.length > 0 && visiblePools.every((p) => selectedIds.includes(p.id));
  const toggleSelect = (id, checked, shiftKey) => {
    const anchorId = selectionAnchorRef.current;
    setSelectedIds((prev) => updateProxyPoolSelection(visiblePools, prev, { id, checked, shiftKey, anchorId }));
    selectionAnchorRef.current = id;
  };
  // Select-all covers the current page only; cross-page picks stay selected.
  const toggleSelectAll = () => {
    setSelectedIds((prev) => allSelected
      ? prev.filter((id) => !visiblePools.some((p) => p.id === id))
      : [...new Set([...prev, ...visiblePools.map((p) => p.id)])]);
    selectionAnchorRef.current = null;
  };
  const clearSelection = () => {
    setSelectedIds([]);
    selectionAnchorRef.current = null;
  };

  const bulkSetActive = async (isActive) => {
    let targets = selectedIds;
    if (targets.length === 0) {
      // "All pools" must still mean all filtered pools, not just this page.
      try {
        const params = new URLSearchParams({ idsOnly: "true" });
        if (appliedSearch) params.set("search", appliedSearch);
        if (statusFilter !== "all") params.set("status", statusFilter);
        const res = await fetch(`/api/proxy-pools?${params}`, { cache: "no-store" });
        const data = await res.json();
        targets = res.ok ? (data.ids || []) : [];
      } catch { targets = []; }
    }
    if (targets.length === 0) return;
    setBulkBusy(true);
    try {
      const res = await fetch("/api/proxy-pools/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: isActive ? "activate" : "deactivate", ids: targets }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        notify.error(data.error || "Failed to update proxy pools");
        return;
      }
      await fetchProxyPools();
      notify.success(`${isActive ? "Activated" : "Deactivated"} ${data.updated ?? 0}`);
    } catch (error) {
      console.log("Error updating proxy pools:", error);
      notify.error("Failed to update proxy pools");
    } finally {
      setBulkBusy(false);
    }
  };

  const bulkDelete = async () => {
    if (selectedIds.length === 0) return;
    setConfirmState({
      title: "Delete Proxy Pools",
      message: `Delete ${selectedIds.length} proxy pool(s)?`,
      onConfirm: async () => {
        setConfirmState(null);
        setBulkBusy(true);
        try {
          const res = await fetch("/api/proxy-pools/bulk", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "delete", ids: selectedIds }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            notify.error(data.error || "Failed to delete proxy pools");
            return;
          }
          await fetchProxyPools();
          clearSelection();
          notify.success(`Deleted ${data.deleted ?? 0}${data.skippedBound ? `, ${data.skippedBound} bound` : ""}${data.skipped ? `, ${data.skipped} skipped` : ""}`);
        } catch (error) {
          console.log("Error deleting proxy pools:", error);
          notify.error("Failed to delete proxy pools");
        } finally {
          setBulkBusy(false);
        }
      }
    });
  };
  const bulkRotate = async () => {
    const rotatable = proxyPools.filter((p) => selectedIds.includes(p.id) && (p.rotateLink || p.rotateUrl));
    if (rotatable.length === 0) {
      notify.warning("No selected proxy pools have a rotate link configured.");
      return;
    }
    setBulkBusy(true);
    try {
      const res = await fetch("/api/proxy-pools/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rotate", ids: rotatable.map((p) => p.id) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        notify.error(data.error || "Failed to rotate proxy IPs");
        return;
      }
      let state = data;
      while (state.running) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const poll = await fetch("/api/proxy-pools/bulk", { cache: "no-store" });
        if (!poll.ok) break;
        state = await poll.json();
      }
      await fetchProxyPools();
      notify.success(`Rotated IP for ${state.rotated ?? 0} pool(s)${state.failed ? `, failed ${state.failed}` : ""}`);
    } catch (error) {
      console.log("Error rotating proxy IPs:", error);
      notify.error("Failed to rotate proxy IPs");
    } finally {
      setBulkBusy(false);
    }
  };


  const healthPollRef = useRef(null);
  const healthSummaryForRef = useRef(null);

  const stopHealthPolling = () => {
    if (healthPollRef.current) {
      clearInterval(healthPollRef.current);
      healthPollRef.current = null;
    }
  };

  const runDeleteFailed = useCallback(async () => {
    setBulkBusy(true);
    try {
      const res = await fetch("/api/proxy-pools/delete-failed", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        notify.error(errorText(data, "Failed to delete failed proxies"));
        return;
      }
      await fetchProxyPools();
      notify.success(`Deleted ${data.deleted} failed proxies${data.skippedBound ? `, ${data.skippedBound} kept (still bound)` : ""}`);
    } catch {
      notify.error("Failed to delete failed proxies");
    } finally {
      setBulkBusy(false);
    }
  }, [fetchProxyPools, notify]);

  const confirmDeleteFailed = useCallback((count, message) => {
    setConfirmState({
      title: "Delete Failed Proxies",
      message,
      onConfirm: async () => {
        setConfirmState(null);
        await runDeleteFailed();
      },
    });
  }, [runDeleteFailed]);

  const watchHealthJob = useCallback(() => {
    stopHealthPolling();
    healthPollRef.current = setInterval(async () => {
      try {
        const res = await fetch("/api/proxy-pools/test-all", { cache: "no-store" });
        const state = await res.json();
        setHealthProgress({ current: state.done || 0, total: state.total || 0 });
        if (!state.running) {
          stopHealthPolling();
          setHealthChecking(false);
          await fetchProxyPools();
          if (state.finishedAt && healthSummaryForRef.current !== state.finishedAt) {
            healthSummaryForRef.current = state.finishedAt;
            if (state.failed > 0) {
              confirmDeleteFailed(
                state.failed,
                `Health check done. Alive: ${state.passed}, Dead: ${state.failed}.\n\nDelete the ${state.failed} dead proxies? Pools still bound to a connection are kept.`
              );
            } else {
              notify.success(`Health check done. Alive: ${state.passed}, Dead: 0`);
            }
          }
        }
      } catch {
        stopHealthPolling();
        setHealthChecking(false);
      }
    }, 2000);
  }, [fetchProxyPools, notify, confirmDeleteFailed]);

  // Server-side health check: one POST starts a background job on the server
  // (selected pools when a selection exists, otherwise every pool) and the
  // page polls its progress. Tested pools update in place: alive stay/become
  // active, dead are deactivated and marked failed.
  const handleHealthCheck = async () => {
    if (total === 0) return;
    try {
      const res = await fetch("/api/proxy-pools/test-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selectedIds.length > 0 ? { ids: selectedIds } : {}),
      });
      const state = await res.json();
      if (!res.ok) {
        notify.error(state.error || "Failed to start health check");
        return;
      }
      setHealthChecking(true);
      setHealthProgress({ current: state.done || 0, total: state.total || 0 });
      watchHealthJob();
    } catch {
      notify.error("Failed to start health check");
    }
  };

  const handleDeleteFailed = () => {
    const count = failedCount;
    if (count === 0) return;
    confirmDeleteFailed(count, `Delete ${count} proxies that failed their last test? Pools still bound to a connection are kept.`);
  };

  const runDeleteAll = useCallback(async () => {
    setBulkBusy(true);
    try {
      const res = await fetch("/api/proxy-pools/delete-all", { method: "POST" });
      const data = await res.json();
      if (!res.ok) {
        notify.error(errorText(data, "Failed to delete all proxies"));
        return;
      }
      await fetchProxyPools();
      clearSelection();
      notify.success(`Deleted ${data.deletedPools} proxy pools, ${data.unpinnedConnections} connection(s) switched to DIRECT`);
    } catch {
      notify.error("Failed to delete all proxies");
    } finally {
      setBulkBusy(false);
    }
  }, [fetchProxyPools, notify]);

  // Delete-all confirm: fetch the live counts first (pools + bound
  // connections) so the modal states exactly what will be destroyed.
  // idsOnly keeps the response light — no pool rows are downloaded.
  const handleDeleteAll = useCallback(async () => {
    if (total === 0) return;
    setBulkBusy(true);
    try {
      const res = await fetch("/api/proxy-pools?idsOnly=true&includeUsage=true", { cache: "no-store" });
      const data = await res.json();
      const poolCount = res.ok ? (data.total ?? 0) : total;
      const boundCount = res.ok ? (data.boundConnectionCount ?? 0) : 0;
      setConfirmState({
        title: "Delete All Proxy Pools",
        message: `Delete all ${poolCount} proxy pool(s)? ${boundCount} connection(s) are currently using a pool and will be switched back to DIRECT (no proxy). This cannot be undone.`,
        confirmText: "Delete all",
        onConfirm: async () => {
          setConfirmState(null);
          await runDeleteAll();
        },
      });
    } catch {
      notify.error("Failed to load proxy counts");
    } finally {
      setBulkBusy(false);
    }
  }, [total, runDeleteAll, notify]);

  // Resume watching if a health-check job is already running (e.g. it was
  // started before a page refresh).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/proxy-pools/test-all", { cache: "no-store" });
        const state = await res.json();
        if (!cancelled && state.running) {
          setHealthChecking(true);
          setHealthProgress({ current: state.done || 0, total: state.total || 0 });
          watchHealthJob();
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
      stopHealthPolling();
    };
  }, [watchHealthJob]);

  // No auto-prune of selectedIds against the current page: pruning here
  // would wipe selections made on other pages. Deleted ids are pruned
  // in their own delete handlers instead.

  const openBatchImportModal = () => {
    setBatchImportText("");
    setShowBatchImportModal(true);
  };

  const closeBatchImportModal = () => {
    if (importing) return;
    setShowBatchImportModal(false);
  };

  const openVercelModal = () => {
    setVercelForm({ vercelToken: "", projectName: "vercel-relay" });
    setShowVercelModal(true);
  };

  const closeVercelModal = () => {
    if (deploying) return;
    setShowVercelModal(false);
  };

  const openCloudflareModal = () => {
    setCloudflareForm({ accountId: "", apiToken: "", projectName: "cloudflare-relay" });
    setShowCloudflareModal(true);
  };

  const closeCloudflareModal = () => {
    if (deploying) return;
    setShowCloudflareModal(false);
  };

  const openDenoModal = () => {
    setDenoForm({ denoToken: "", orgDomain: "", projectName: "" });
    setShowDenoModal(true);
  };

  const closeDenoModal = () => {
    if (deploying) return;
    setShowDenoModal(false);
  };

  const openNetlifyModal = () => {
    setNetlifyForm({ netlifyToken: "", projectName: "netlify-relay" });
    setShowNetlifyModal(true);
  };

  const closeNetlifyModal = () => {
    if (deploying) return;
    setShowNetlifyModal(false);
  };

  const handleVercelDeploy = async () => {
    if (!vercelForm.vercelToken.trim()) return;
    setDeploying(true);
    try {
      const res = await fetch("/api/proxy-pools/vercel-deploy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(vercelForm),
      });
      const data = await res.json();
      if (res.ok) {
        await fetchProxyPools();
        closeVercelModal();
        notify.success(`Deployed: ${data.deployUrl}`);
      } else {
        notify.error(errorText(data, "Deploy failed"));
      }
    } catch (error) {
      console.log("Error deploying Vercel relay:", error);
      notify.error("Deploy failed");
    } finally {
      setDeploying(false);
    }
  };

  const handleCloudflareDeploy = async () => {
    if (!cloudflareForm.accountId.trim() || !cloudflareForm.apiToken.trim()) return;
    setDeploying(true);
    try {
      const res = await fetch("/api/proxy-pools/cloudflare-deploy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cloudflareForm),
      });
      const data = await res.json();
      if (res.ok) {
        await fetchProxyPools();
        closeCloudflareModal();
        notify.success(`Deployed: ${data.deployUrl}`);
      } else {
        notify.error(errorText(data, "Deploy failed"));
      }
    } catch (error) {
      console.log("Error deploying Cloudflare relay:", error);
      notify.error("Deploy failed");
    } finally {
      setDeploying(false);
    }
  };

  const handleDenoDeploy = async () => {
    if (!denoForm.denoToken.trim()) return;
    setDeploying(true);
    try {
      const res = await fetch("/api/proxy-pools/deno-deploy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(denoForm),
      });
      const data = await res.json();
      if (res.ok) {
        await fetchProxyPools();
        closeDenoModal();
        notify.success(`Deployed: ${data.deployUrl}`);
      } else {
        notify.error(errorText(data, "Deploy failed"));
      }
    } catch (error) {
      console.log("Error deploying Deno relay:", error);
      notify.error("Deploy failed");
    } finally {
      setDeploying(false);
    }
  };

  const handleNetlifyDeploy = async () => {
    if (!netlifyForm.netlifyToken.trim()) return;
    setDeploying(true);
    try {
      const res = await fetch("/api/proxy-pools/netlify-deploy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(netlifyForm),
      });
      const data = await res.json();
      if (res.ok) {
        await fetchProxyPools();
        closeNetlifyModal();
        notify.success(`Deployed: ${data.deployUrl}`);
      } else {
        notify.error(errorText(data, "Deploy failed"));
      }
    } catch (error) {
      console.log("Error deploying Netlify relay:", error);
      notify.error("Deploy failed");
    } finally {
      setDeploying(false);
    }
  };

  const parseProxyLine = (line) => {
    let trimmed = line.trim();
    if (!trimmed) return null;

    let rotateLink = "";
    if (trimmed.includes("|")) {
      const parts = trimmed.split("|");
      trimmed = parts[0].trim();
      rotateLink = parts.slice(1).join("|").trim();
    }

    if (trimmed.includes("://")) {
      const parsed = new URL(trimmed);
      const hostLabel = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      return {
        proxyUrl: parsed.toString(),
        rotateLink: rotateLink || undefined,
        name: `Imported ${hostLabel}`,
      };
    }

    const parts = trimmed.split(":");
    if (parts.length === 4) {
      const [host, port, username, password] = parts;
      if (!host || !port || !username || !password) {
        throw new Error("Invalid host:port:user:pass format");
      }

      const proxyUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}`;
      return {
        proxyUrl,
        rotateLink: rotateLink || undefined,
        name: `Imported ${host}:${port}`,
      };
    }

    if (parts.length === 2) {
      const [host, port] = parts;
      if (!host || !port || isNaN(Number(port))) {
        throw new Error("Invalid host:port format");
      }
      return {
        proxyUrl: `http://${host}:${port}`,
        rotateLink: rotateLink || undefined,
        name: `Imported ${host}:${port}`,
      };
    }

    throw new Error("Unsupported format. Use host:port, host:port:user:pass, or URL");
  };

  const handleBatchImport = async () => {
    const lines = batchImportText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      notify.warning("Please paste at least one proxy line.");
      return;
    }

    const parsedEntries = [];
    const invalidLines = [];

    lines.forEach((line, index) => {
      try {
        const parsed = parseProxyLine(line);
        if (parsed) {
          parsedEntries.push({
            ...parsed,
            lineNumber: index + 1,
          });
        }
      } catch (error) {
        invalidLines.push(`Line ${index + 1}: ${error.message}`);
      }
    });

    if (invalidLines.length > 0) {
      notify.error(`Invalid proxy format:\n${invalidLines.join("\n")}`);
      return;
    }

    setImporting(true);
    try {
      const res = await fetch("/api/proxy-pools/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: parsedEntries.map((entry) => ({
            name: entry.name,
            proxyUrl: entry.proxyUrl,
            rotateLink: entry.rotateLink || "",
            noProxy: "",
            isActive: true,
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        notify.error(errorText(data, "Batch import failed"));
        return;
      }
      await fetchProxyPools();
      setShowBatchImportModal(false);
      notify.success(`Batch import completed: Created ${data.created ?? 0}, Skipped ${data.skipped ?? 0}, Failed ${data.failed ?? 0}`);
    } catch (error) {
      console.log("Error batch importing proxies:", error);
      notify.error("Batch import failed");
    } finally {
      setImporting(false);
    }
  };

  if (loading) {
    return (
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-1 sm:gap-6 sm:px-0">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-none flex-col gap-2 px-1 sm:px-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <Badge variant="default">Total: {total}</Badge>
          <Badge variant="success">Active: {activeCount}</Badge>
          {failedCount > 0 && <Badge variant="error">Failed: {failedCount}</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative" ref={relayMenuRef}>
            <Button
              size="sm"
              variant="secondary"
              icon="rocket_launch"
              onClick={() => setShowRelayMenu(!showRelayMenu)}
            >
              Deploy Relay
              <span className="material-symbols-outlined ml-1 text-[16px]">
                {showRelayMenu ? "expand_less" : "expand_more"}
              </span>
            </Button>

            {showRelayMenu && (
              <div className="absolute left-0 top-full z-50 mt-1 w-48 rounded-xl border border-black/10 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-zinc-900 sm:left-auto sm:right-0">
                <button
                  onClick={() => {
                    openCloudflareModal();
                    setShowRelayMenu(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-text-main transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[20px] text-orange-500">cloud</span>
                  Cloudflare Relay
                </button>
                <button
                  onClick={() => {
                    openVercelModal();
                    setShowRelayMenu(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-text-main transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[20px] text-blue-500">cloud_upload</span>
                  Vercel Relay
                </button>
                <button
                  onClick={() => {
                    openDenoModal();
                    setShowRelayMenu(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-text-main transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[20px] text-green-500">terminal</span>
                  Deno Relay
                </button>
                <button
                  onClick={() => {
                    openNetlifyModal();
                    setShowRelayMenu(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-text-main transition-colors hover:bg-black/5 dark:hover:bg-white/5"
                >
                  <span className="material-symbols-outlined text-[20px] text-teal-500">deployed_code</span>
                  Netlify Relay
                </button>
              </div>
            )}
          </div>

          <Button size="sm" variant="secondary" icon="upload" onClick={openBatchImportModal}>
            Batch Import
          </Button>
          <Button size="sm" icon="add" onClick={openCreateModal}>Add Proxy Pool</Button>
        </div>
      </div>

      <Card padding="sm">
        <div className="mb-1.5 flex flex-wrap items-center gap-2 xl:flex-nowrap">
          <Input
            placeholder="Search pool name…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-w-[9rem] flex-1 max-w-48 text-xs"
          />
          <select
            id="proxy-pool-status-filter"
            aria-label="Status filter"
            value={statusFilter}
            disabled={bulkBusy || healthChecking}
            onChange={(event) => { setStatusFilter(event.target.value); setPage(1); clearSelection(); }}
            className="h-9 shrink-0 rounded-lg border border-border bg-background px-2 text-xs text-text-main"
          >
            <option value="all">All</option>
            <option value="enabled">Enabled</option>
            <option value="disabled">Disabled</option>
            <option value="failed">Failed</option>
          </select>
          {visiblePools.length > 0 && (
            <label
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-text-muted cursor-pointer"
              title="Select all visible rows (Shift+click to select a range)"
            >
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleSelectAll}
                disabled={bulkBusy || healthChecking}
                className="size-3.5 rounded border-black/20 dark:border-white/20"
              />
              {allSelected ? "Unselect" : "Select all"}
            </label>
          )}
          <span className="hidden shrink-0 whitespace-nowrap text-xs text-text-muted lg:inline">
            {visiblePools.length}/{total}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              icon={healthChecking ? "progress_activity" : "health_and_safety"}
              onClick={handleHealthCheck}
              disabled={healthChecking || bulkBusy || total === 0}
            >
              {healthChecking
                ? `${healthProgress.current}/${healthProgress.total}`
                : selectedIds.length > 0
                  ? `Check (${selectedIds.length})`
                  : "Health Check"}
            </Button>
            {failedCount > 0 && (
              <Button size="sm" variant="danger" icon="delete" onClick={handleDeleteFailed} disabled={bulkBusy || healthChecking}>
                Del failed ({failedCount})
              </Button>
            )}
            <Button size="sm" variant="danger" icon="delete_forever" onClick={handleDeleteAll} disabled={bulkBusy || healthChecking || total === 0}>
              Delete all
            </Button>
          </div>
        </div>

        {(selectedIds.length > 0 || healthChecking) && (
          <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-2.5 py-1.5">
            <span className="material-symbols-outlined text-[18px] text-primary">checklist</span>
            <span className="text-xs font-medium text-primary">
              {selectedIds.length > 0 ? `${selectedIds.length} selected` : "All pools"}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {selectedIds.length > 0 && (
                <>
                  <Button size="sm" variant="secondary" icon="toggle_on" onClick={() => bulkSetActive(true)} disabled={bulkBusy || healthChecking}>
                    Activate
                  </Button>
                  <Button size="sm" variant="secondary" icon="toggle_off" onClick={() => bulkSetActive(false)} disabled={bulkBusy || healthChecking}>
                    Deactivate
                  </Button>
                  <Button size="sm" variant="secondary" icon="sync" onClick={bulkRotate} disabled={bulkBusy || healthChecking}>
                    Rotate IP
                  </Button>
                  <Button size="sm" variant="secondary" icon="delete" onClick={bulkDelete} disabled={bulkBusy || healthChecking}>
                    Delete
                  </Button>
                  <Button size="sm" variant="ghost" onClick={clearSelection} disabled={bulkBusy || healthChecking}>
                    Clear
                  </Button>
                </>
              )}
            </div>
          </div>
        )}

        {proxyPools.length === 0 ? (
          <div className="text-center py-10">
            <p className="text-text-main font-medium mb-1">{appliedSearch ? `No pools match "${appliedSearch}"` : statusFilter !== "all" ? `No ${statusFilter} pools` : "No proxy pool entries yet"}</p>
            <p className="text-sm text-text-muted mb-4">
              {appliedSearch ? "Try a different search." : "Create a proxy pool entry, then assign it to connections."}
            </p>
            <Button icon="add" onClick={openCreateModal}>Add Proxy Pool</Button>
          </div>
        ) : (
          <div className="w-full overflow-hidden">
            <table className="w-full table-fixed text-left text-xs">
              <colgroup>
                <col className="w-7" />
                <col className="w-[136px]" />
                <col />
                <col className="w-[50px]" />
                <col className="w-[108px]" />
                <col className="w-[78px]" />
                <col className="w-[38px]" />
                <col className="w-[74px]" />
                <col className="w-[136px]" />
              </colgroup>
              <thead>
                <tr className="border-b border-black/10 text-[10px] uppercase text-text-muted dark:border-white/10">
                  <th className="px-1 py-1.5" />
                  <th className="px-1.5 py-1.5 whitespace-nowrap">
                    <button type="button" className="inline-flex items-center gap-0.5 hover:text-text-main" onClick={() => toggleSort("name")}>
                      Name {sort === "name" ? (dir === "asc" ? "↑" : "↓") : "↕"}
                    </button>
                  </th>
                  <th className="px-1.5 py-1.5 whitespace-nowrap">Proxy URL</th>
                  <th className="px-1 py-1.5 whitespace-nowrap">Type</th>
                  <th className="px-1 py-1.5 whitespace-nowrap">
                    <button type="button" className="inline-flex items-center gap-0.5 hover:text-text-main" onClick={() => toggleSort("testStatus")}>
                      Status {sort === "testStatus" ? (dir === "asc" ? "↑" : "↓") : "↕"}
                    </button>
                  </th>
                  <th className="px-1 py-1.5 whitespace-nowrap">
                    <button type="button" className="inline-flex items-center gap-0.5 hover:text-text-main" onClick={() => toggleSort("lastLatencyMs")}>
                      Latency {sort === "lastLatencyMs" ? (dir === "asc" ? "↑" : "↓") : "↕"}
                    </button>
                  </th>
                  <th className="px-1 py-1.5 text-center whitespace-nowrap">Bnd</th>
                  <th className="px-1 py-1.5 whitespace-nowrap">
                    <button type="button" className="inline-flex items-center gap-0.5 hover:text-text-main" onClick={() => toggleSort("lastTestedAt")}>
                      Tested {sort === "lastTestedAt" ? (dir === "asc" ? "↑" : "↓") : "↕"}
                    </button>
                  </th>
                  <th className="px-1 py-1.5 text-right whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.05]">
                {visiblePools.map((pool) => {
                  const isDirect = pool.id === "direct" || pool.type === "direct" || pool.name === "Direct";
                  const rotateLink = pool.rotateLink || pool.rotateUrl || "";
                  const isEditing = editingRow?.id === pool.id;
                  const testedTooltip = [
                    `Last tested: ${formatDateTime(pool.lastTestedAt)}`,
                    pool.lastExitIp ? `Exit IP: ${pool.lastExitIp}` : null,
                    pool.lastError ? `Error: ${pool.lastError}` : null,
                    pool.createdAt ? `Created: ${formatDateTime(pool.createdAt)}` : null,
                  ].filter(Boolean).join("\n");
                  const latencyTooltip = pool.lastLatencyMs != null
                    ? `${Math.round(Number(pool.lastLatencyMs))}ms (${pool.lastLatencySource === "live" ? "live" : "check"} · ${formatDateTime(pool.lastLatencyAt)})`
                    : "No latency recorded yet";
                  const statusDotClass = (pool.healthStatus === "failed" || pool.testStatus === "error")
                    ? "bg-red-500"
                    : pool.testStatus === "active"
                      ? "bg-emerald-500"
                      : "bg-zinc-400";
                  return (
                    <tr key={pool.id} className={`h-[30px] ${isEditing ? "bg-primary/[0.03]" : "hover:bg-black/[0.02] dark:hover:bg-white/[0.02]"}`}>
                      <td className="px-1 py-1 align-middle">
                        {!isDirect ? (
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(pool.id)}
                            onChange={(e) => toggleSelect(pool.id, e.target.checked, e.nativeEvent.shiftKey === true)}
                            disabled={bulkBusy || healthChecking}
                            aria-label={`Select ${pool.name}`}
                            className="size-3.5 rounded border-black/20 dark:border-white/20"
                          />
                        ) : null}
                      </td>
                      <td className="overflow-hidden px-2 py-1 align-middle whitespace-nowrap">
                        {isEditing ? (
                          <input
                            value={editingRow.name}
                            onChange={(e) => setEditingRow((prev) => ({ ...prev, name: e.target.value }))}
                            disabled={savingRowId === pool.id}
                            className="w-full rounded border border-black/10 bg-background px-1.5 py-0.5 text-xs dark:border-white/10"
                          />
                        ) : (
                          <div className="flex min-w-0 items-center gap-1" title={`${pool.name}\nCreated: ${formatDateTime(pool.createdAt)}`}>
                            <span className="truncate font-medium text-text-main">{pool.name}</span>
                            {rotateLink ? (
                              <span className="material-symbols-outlined shrink-0 text-[13px] text-sky-500" title={`Rotate: ${rotateLink}`}>sync</span>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="overflow-hidden px-2 py-1 align-middle whitespace-nowrap">
                        {isEditing ? (
                          <input
                            value={editingRow.proxyUrl}
                            onChange={(e) => setEditingRow((prev) => ({ ...prev, proxyUrl: e.target.value }))}
                            disabled={isDirect || savingRowId === pool.id}
                            placeholder="http://host:port"
                            className="w-full rounded border border-black/10 bg-background px-1.5 py-0.5 font-mono text-[11px] dark:border-white/10 disabled:opacity-60"
                          />
                        ) : (
                          <p
                            className="truncate font-mono text-[11px] text-text-main"
                            title={isDirect ? "Direct (No Proxy)" : `${maskProxyUrlDisplay(pool.proxyUrl)}${pool.noProxy ? `\nNo proxy: ${pool.noProxy}` : ""}`}
                          >
                            {isDirect ? "Direct (No Proxy)" : maskProxyUrlDisplay(pool.proxyUrl)}
                          </p>
                        )}
                      </td>
                      <td className="overflow-hidden px-1.5 py-1 align-middle whitespace-nowrap">
                        <span className="inline-block truncate rounded bg-black/5 px-1.5 py-0.5 text-[10px] font-medium text-text-muted dark:bg-white/10">
                          {(pool.type || "http").replace(" relay", "")}
                        </span>
                      </td>
                      <td className="overflow-hidden px-1 py-1 align-middle whitespace-nowrap">
                        <div className="flex items-center gap-1" title={`Enabled: ${pool.isActive ? "yes" : "no"} · Test: ${pool.testStatus || "unknown"}${pool.healthStatus === "failed" ? " (health failed)" : ""}`}>
                          <Toggle
                            size="sm"
                            checked={pool.isActive === true}
                            onChange={() => handleToggleActive(pool)}
                            title={pool.isActive ? "Disable" : "Enable"}
                          />
                          <span className={`inline-block size-2 shrink-0 rounded-full ${statusDotClass}`} />
                          <span className="truncate text-[11px] text-text-muted">
                            {pool.healthStatus === "failed" ? "fail" : (pool.testStatus || "—")}
                          </span>
                        </div>
                      </td>
                      <td className="overflow-hidden px-1.5 py-1 align-middle whitespace-nowrap font-mono text-[11px]" title={latencyTooltip}>
                        <span className={getLatencyClass(pool.lastLatencyMs)}>
                          {formatLatency(pool.lastLatencyMs)}
                        </span>
                      </td>
                      <td className="px-1 py-1 text-center align-middle whitespace-nowrap">
                        <span className="inline-block rounded bg-black/5 px-1.5 py-0.5 text-[10px] font-medium text-text-muted dark:bg-white/10">
                          {pool.boundConnectionCount || 0}
                        </span>
                      </td>
                      <td className="overflow-hidden px-1.5 py-1 align-middle whitespace-nowrap font-mono text-[11px] text-text-muted" title={testedTooltip}>
                        <span className={pool.lastError ? "text-red-500" : undefined}>
                          {formatCompactTime(pool.lastTestedAt)}
                        </span>
                      </td>
                      <td className="px-1 py-1 align-middle whitespace-nowrap">
                        <div className="flex items-center justify-end gap-0.5">
                          {isEditing ? (
                            <>
                              <button
                                onClick={saveInlineEdit}
                                className="rounded p-0.5 text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                                title="Save"
                                disabled={savingRowId === pool.id}
                              >
                                <span className="material-symbols-outlined text-[16px]">
                                  {savingRowId === pool.id ? "progress_activity" : "check"}
                                </span>
                              </button>
                              <button
                                onClick={cancelInlineEdit}
                                className="rounded p-0.5 text-text-muted hover:bg-black/5 dark:hover:bg-white/5"
                                title="Cancel"
                                disabled={savingRowId === pool.id}
                              >
                                <span className="material-symbols-outlined text-[16px]">close</span>
                              </button>
                            </>
                          ) : (
                            <>
                              {rotateLink && (
                                <button
                                  onClick={() => handleRotate(pool.id)}
                                  className="rounded p-0.5 text-text-muted hover:bg-sky-500/10 hover:text-sky-500"
                                  title="Rotate IP"
                                  disabled={rotatingId === pool.id}
                                >
                                  <span
                                    className="material-symbols-outlined text-[15px]"
                                    style={rotatingId === pool.id ? { animation: "spin 1s linear infinite" } : undefined}
                                  >
                                    {rotatingId === pool.id ? "progress_activity" : "sync"}
                                  </span>
                                </button>
                              )}
                              <button
                                onClick={() => handleTest(pool.id)}
                                className="rounded p-0.5 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                                title="Test proxy"
                                disabled={testingId === pool.id}
                              >
                                <span
                                  className="material-symbols-outlined text-[15px]"
                                  style={testingId === pool.id ? { animation: "spin 1s linear infinite" } : undefined}
                                >
                                  {testingId === pool.id ? "progress_activity" : "science"}
                                </span>
                              </button>
                              <button
                                onClick={() => startInlineEdit(pool)}
                                className="rounded p-0.5 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                                title="Edit inline"
                              >
                                <span className="material-symbols-outlined text-[15px]">edit</span>
                              </button>
                              <button
                                onClick={() => openEditModal(pool)}
                                className="rounded p-0.5 text-text-muted hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
                                title="Advanced edit"
                              >
                                <span className="material-symbols-outlined text-[15px]">tune</span>
                              </button>
                              {!isDirect && (
                                <button
                                  onClick={() => handleDelete(pool)}
                                  className="rounded p-0.5 text-red-500 hover:bg-red-500/10"
                                  title="Delete"
                                >
                                  <span className="material-symbols-outlined text-[15px]">delete</span>
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && (
          <Pagination
            currentPage={page}
            pageSize={pageSize}
            totalItems={total}
            onPageChange={(p) => setPage(p)}
            onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
            className="py-2"
          />
        )}
      </Card>

      <Modal
        isOpen={showBatchImportModal}
        title="Batch Import Proxies"
        onClose={closeBatchImportModal}
      >
        <div className="flex flex-col gap-4">
          <div>
            <label className="text-sm font-medium text-text-main mb-1 block">Paste Proxy List (One per line)</label>
            <textarea
              value={batchImportText}
              onChange={(e) => setBatchImportText(e.target.value)}
              placeholder={"127.0.0.1:7897\n127.0.0.1:7897:user:pass\n127.0.0.1:7897:user:pass|https://api.proxyservice.com/rotate?key=xyz\nhttp://user:pass@127.0.0.1:7897"}
              className="w-full min-h-[180px] py-2 px-3 text-sm text-text-main bg-white dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-md focus:ring-1 focus:ring-primary/30 focus:border-primary/50 focus:outline-none transition-all font-mono"
            />
            <p className="text-xs text-text-muted mt-1">
              Supported formats: host:port, host:port:user:pass, URL, or with rotate link via | (e.g. host:port:user:pass|https://rotate.api)
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button fullWidth onClick={handleBatchImport} disabled={!batchImportText.trim() || importing}>
              {importing ? "Importing..." : "Import"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeBatchImportModal} disabled={importing}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showVercelModal}
        title="Deploy Vercel Relay"
        onClose={closeVercelModal}
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-lg bg-blue-500/5 border border-blue-500/10 p-3 flex flex-col gap-1.5">
            <p className="text-sm text-text-main font-medium">What is Vercel Relay?</p>
            <p className="text-xs text-text-muted">
              Deploys an edge relay function to Vercel. All AI provider requests will be forwarded through Vercel&apos;s edge network, masking your real IP from providers.
            </p>
            <ul className="text-xs text-text-muted list-disc pl-4 space-y-0.5">
              <li>Your IP is replaced by Vercel&apos;s dynamic edge IPs (hundreds of IPs across 20+ global regions)</li>
              <li>Vercel serves millions of apps — providers can&apos;t block Vercel IPs without affecting legitimate traffic</li>
              <li>Free tier: 100GB bandwidth/month, 500K edge invocations</li>
              <li>Deploy multiple relays on different accounts for more IP diversity</li>
            </ul>
          </div>
          <Input
            label="Vercel API Token"
            value={vercelForm.vercelToken}
            onChange={(e) => setVercelForm((prev) => ({ ...prev, vercelToken: e.target.value }))}
            placeholder="your-vercel-api-token"
            hint={<>Token is used once for deployment and not stored. <a href="https://vercel.com/account/tokens" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Get token →</a></>}
            type="password"
          />
          <Input
            label="Project Name"
            value={vercelForm.projectName}
            onChange={(e) => setVercelForm((prev) => ({ ...prev, projectName: e.target.value }))}
            placeholder="my-relay"
            hint="Unique name for your Vercel project. Leave empty for auto-generated name."
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              fullWidth
              onClick={handleVercelDeploy}
              disabled={!vercelForm.vercelToken.trim() || deploying}
            >
              {deploying ? "Deploying... (may take ~1 min)" : "Deploy"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeVercelModal} disabled={deploying}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showCloudflareModal}
        title="Deploy Cloudflare Relay"
        onClose={closeCloudflareModal}
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-lg bg-orange-500/5 border border-orange-500/10 p-3 flex flex-col gap-1.5">
            <p className="text-sm text-text-main font-medium">What is Cloudflare Relay?</p>
            <p className="text-xs text-text-muted">
              Deploys a Cloudflare Worker as a proxy relay. All AI provider requests will be forwarded through Cloudflare&apos;s global edge network.
            </p>
            <ul className="text-xs text-text-muted list-disc pl-4 space-y-0.5">
              <li>High performance global routing and IP masking via Cloudflare Workers</li>
              <li>Free tier: 100,000 requests per day</li>
              <li>Requires Cloudflare Account ID and a Workers API Token (Edit Workers permission)</li>
            </ul>
            <div className="mt-2 pt-2 border-t border-orange-500/10 text-xs text-text-muted">
              <p className="font-medium text-text-main mb-1">How to generate your API Token:</p>
              <ol className="list-decimal pl-4 space-y-0.5">
                <li>Go to <b>My Profile</b> → <b>API Tokens</b> → <b>Create Token</b></li>
                <li>Scroll down to <b>Custom Token</b> and click <b>Get started</b></li>
                <li>Under <b>Permissions</b>: Account | Workers Scripts | Edit</li>
                <li>Under <b>Account Resources</b>: Include | Account | <i>Your Account Name</i></li>
                <li>Click <b>Continue to summary</b> → <b>Create Token</b></li>
              </ol>
            </div>
          </div>
          <Input
            label="Account ID"
            value={cloudflareForm.accountId}
            onChange={(e) => setCloudflareForm((prev) => ({ ...prev, accountId: e.target.value }))}
            placeholder="your-cloudflare-account-id"
            hint={<>Found on the right side of the Cloudflare dashboard overview page.</>}
          />
          <Input
            label="API Token"
            value={cloudflareForm.apiToken}
            onChange={(e) => setCloudflareForm((prev) => ({ ...prev, apiToken: e.target.value }))}
            placeholder="your-cloudflare-api-token"
            hint={<>Requires "Workers Scripts: Edit" permission. <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Get token →</a></>}
            type="password"
          />
          <Input
            label="Worker Name"
            value={cloudflareForm.projectName}
            onChange={(e) => setCloudflareForm((prev) => ({ ...prev, projectName: e.target.value }))}
            placeholder="my-relay"
            hint="Unique name for your Cloudflare Worker. Leave empty for auto-generated name."
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              fullWidth
              onClick={handleCloudflareDeploy}
              disabled={!cloudflareForm.accountId.trim() || !cloudflareForm.apiToken.trim() || deploying}
            >
              {deploying ? "Deploying..." : "Deploy Worker"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeCloudflareModal} disabled={deploying}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showDenoModal}
        title="Deploy Deno Relay"
        onClose={closeDenoModal}
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-lg bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 p-3 flex flex-col gap-1.5">
            <p className="text-sm text-text-main font-medium">What is Deno Relay?</p>
            <p className="text-xs text-text-muted">
              Deploys a relay worker to Deno Deploy&apos;s global edge network. All AI provider requests are forwarded through Deno&apos;s edge, masking your real IP.
            </p>
            <ul className="text-xs text-text-muted list-disc pl-4 space-y-0.5">
              <li>Deno Deploy v2 runs on a high-performance global edge network</li>
              <li>Free tier: 1M requests & 100GiB outbound traffic per month</li>
              <li>No per-request CPU time limits (unlike Vercel/Cloudflare)</li>
              <li>Support up to 20 active apps & 50 custom domains</li>
              <li>Deploy multiple relays for maximum IP diversity</li>
            </ul>
            <div className="mt-2 pt-2 border-t border-black/10 dark:border-white/10 text-xs text-text-muted">
              <p className="font-medium text-text-main mb-1">How to generate API token:</p>
              <ol className="list-decimal pl-4 space-y-0.5">
                <li>Go to <b>console.deno.com</b></li>
                <li>Select your <b>Organization</b> → <b>Settings</b> → <b>Organization Tokens</b></li>
                <li>Create a <b>Organization Token</b> (prefix <b>ddo_</b>)</li>
              </ol>
            </div>
          </div>
          <Input
            label="Deno Deploy API Token"
            value={denoForm.denoToken}
            onChange={(e) => setDenoForm((prev) => ({ ...prev, denoToken: e.target.value }))}
            placeholder="ddo_xxxxxxxxxxxxxxxx"
            hint={<>Token is used once for deployment, not stored. Found in Organization Settings.</>}
            type="password"
          />
          <Input
            label="Organization Domain"
            value={denoForm.orgDomain}
            onChange={(e) => setDenoForm((prev) => ({ ...prev, orgDomain: e.target.value }))}
            placeholder="your-org.deno.net"
            hint="Organization's default domain. Your relay URL will be in the format: https://my-relay.your-org.deno.net"
          />
          <Input
            label="App Name"
            value={denoForm.projectName}
            onChange={(e) => setDenoForm((prev) => ({ ...prev, projectName: e.target.value }))}
            placeholder="deno-relay"
            hint="Unique app name. Leave empty for auto-generated name."
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              fullWidth
              onClick={handleDenoDeploy}
              disabled={!denoForm.denoToken.trim() || !denoForm.orgDomain.trim() || deploying}
            >
              {deploying ? "Deploying..." : "Deploy Relay"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeDenoModal} disabled={deploying}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showNetlifyModal}
        title="Deploy Netlify Relay"
        onClose={closeNetlifyModal}
      >
        <div className="flex flex-col gap-4">
          <div className="rounded-lg bg-teal-500/5 border border-teal-500/10 p-3 flex flex-col gap-1.5">
            <p className="text-sm text-text-main font-medium">What is Netlify Relay?</p>
            <p className="text-xs text-text-muted">
              Deploys a serverless relay function to Netlify&apos;s global edge network. All AI provider requests are forwarded through Netlify&apos;s edge, masking your real IP.
            </p>
            <ul className="text-xs text-text-muted list-disc pl-4 space-y-0.5">
              <li>Runs on Netlify Functions with a 60-second execution limit and streaming support</li>
              <li>Free tier: 125,000 function invocations and 100GB bandwidth per month</li>
              <li>Relay URL format: https://your-site.netlify.app/.netlify/functions/relay</li>
              <li>Deploy multiple relays on different accounts for more IP diversity</li>
            </ul>
            <div className="mt-2 pt-2 border-t border-teal-500/10 text-xs text-text-muted">
              <p className="font-medium text-text-main mb-1">How to generate API token:</p>
              <ol className="list-decimal pl-4 space-y-0.5">
                <li>Go to <b>User Settings</b> → <b>Applications</b> → <b>Personal access tokens</b></li>
                <li>Select <b>New access token</b> and generate a token</li>
                <li>Copy the token — you won&apos;t see it again after leaving the page</li>
              </ol>
            </div>
          </div>
          <Input
            label="Netlify API Token"
            value={netlifyForm.netlifyToken}
            onChange={(e) => setNetlifyForm((prev) => ({ ...prev, netlifyToken: e.target.value }))}
            placeholder="nfp_xxxxxxxxxxxxxxxx"
            hint={<>Token is used once for deployment and not stored. <a href="https://app.netlify.com/user/applications#personal-access-tokens" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Get token →</a></>}
            type="password"
          />
          <Input
            label="Site Name"
            value={netlifyForm.projectName}
            onChange={(e) => setNetlifyForm((prev) => ({ ...prev, projectName: e.target.value }))}
            placeholder="netlify-relay"
            hint="Unique site name (lowercase letters, numbers, hyphens). Your relay URL will be https://site-name.netlify.app/.netlify/functions/relay"
          />
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              fullWidth
              onClick={handleNetlifyDeploy}
              disabled={!netlifyForm.netlifyToken.trim() || deploying}
            >
              {deploying ? "Deploying... (may take ~1 min)" : "Deploy"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeNetlifyModal} disabled={deploying}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={showFormModal}
        title={editingProxyPool ? "Edit Proxy Pool" : "Add Proxy Pool"}
        onClose={closeFormModal}
      >
        <div className="flex flex-col gap-4">
          <Input
            label="Name"
            value={formData.name}
            onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
            placeholder="Office Proxy"
          />
          {!editingProxyPool || editingProxyPool.id !== "direct" ? (
            <Input
              label="Proxy URL"
              value={formData.proxyUrl}
              onChange={(e) => setFormData((prev) => ({ ...prev, proxyUrl: e.target.value }))}
              placeholder="http://127.0.0.1:7897 hoặc host:port:user:pass"
              hint="Full URL (http://... / socks5://...) or shorthand host:port / host:port:user:pass"
            />
          ) : (
            <div className="rounded-lg bg-emerald-500/5 border border-emerald-500/20 p-2.5 text-xs text-emerald-600 dark:text-emerald-400">
              <span className="font-semibold">Direct Connection:</span> Uses local network interface directly without passing through external proxy servers.
            </div>
          )}
          <Input
            label="Rotate Link / URL (Optional)"
            value={formData.rotateLink}
            onChange={(e) => setFormData((prev) => ({ ...prev, rotateLink: e.target.value }))}
            placeholder="https://api.proxyservice.com/rotate?key=xyz"
            hint="HTTP endpoint to trigger dynamic IP change (e.g. 4G/residential proxy rotation URL)"
          />

          {Boolean(formData.rotateLink.trim()) && (
            <div className="flex flex-col gap-3 p-3 rounded-lg border border-primary/20 bg-primary/5">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-[18px]">sync</span>
                <span className="text-xs font-semibold text-text-main">Rotating Proxy Settings (opencode2api standard)</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Min Rotate Interval (s)"
                  type="number"
                  min="1"
                  value={formData.minIntervalSeconds}
                  onChange={(e) => setFormData((prev) => ({ ...prev, minIntervalSeconds: e.target.value }))}
                  placeholder="60"
                  hint="Thời gian tối thiểu giữa 2 lần xoay IP (giây)"
                />
                <Input
                  label="Max Rotate Interval (s)"
                  type="number"
                  min="0"
                  value={formData.maxIntervalSeconds}
                  onChange={(e) => setFormData((prev) => ({ ...prev, maxIntervalSeconds: e.target.value }))}
                  placeholder="1800"
                  hint="Tự động xoay IP định kỳ (giây, 0 = tắt)"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Failed IP Cache Size"
                  type="number"
                  min="1"
                  max="100"
                  value={formData.failedIpCacheSize}
                  onChange={(e) => setFormData((prev) => ({ ...prev, failedIpCacheSize: e.target.value }))}
                  placeholder="10"
                  hint="Số lượng IP lỗi cache để tự động bỏ qua khi xoay"
                />

                <div className="flex items-center justify-between rounded-lg border border-border/50 p-2.5 bg-surface/50">
                  <div>
                    <p className="font-medium text-xs">Auto Rotate</p>
                    <p className="text-[10px] text-text-muted">Tự động xoay định kỳ khi đạt max interval</p>
                  </div>
                  <Toggle
                    checked={formData.autoRotate === true}
                    onChange={() => setFormData((prev) => ({ ...prev, autoRotate: !prev.autoRotate }))}
                    disabled={saving}
                  />
                </div>
              </div>
            </div>
          )}
          <Input
            label="No Proxy"
            value={formData.noProxy}
            onChange={(e) => setFormData((prev) => ({ ...prev, noProxy: e.target.value }))}
            placeholder="localhost,127.0.0.1,.internal"
            hint="Comma-separated hosts/domains to bypass proxy"
          />

          <div className="flex flex-col gap-3 rounded-lg border border-border/50 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium text-sm">Active</p>
              <p className="text-xs text-text-muted">Inactive pools are ignored by runtime resolution.</p>
            </div>
            <Toggle
              checked={formData.isActive === true}
              onChange={() => setFormData((prev) => ({ ...prev, isActive: !prev.isActive }))}
              disabled={saving}
            />
          </div>

          <div className="flex flex-col gap-3 rounded-lg border border-border/50 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-medium text-sm">Strict Proxy</p>
              <p className="text-xs text-text-muted">Fail request if proxy is unreachable instead of falling back to direct.</p>
            </div>
            <Toggle
              checked={formData.strictProxy === true}
              onChange={() => setFormData((prev) => ({ ...prev, strictProxy: !prev.strictProxy }))}
              disabled={saving}
            />
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              fullWidth
              onClick={handleSave}
              disabled={!formData.name.trim() || !formData.proxyUrl.trim() || saving}
            >
              {saving ? "Saving..." : "Save"}
            </Button>
            <Button fullWidth variant="ghost" onClick={closeFormModal} disabled={saving}>
              Cancel
            </Button>
          </div>
        </div>
      </Modal>

      {/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        confirmText={confirmState?.confirmText || "Confirm"}
        variant="danger"
      />
    </div>
  );
}
