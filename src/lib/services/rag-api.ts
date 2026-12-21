'use client'

// RAG API Service for Philippine Legislation Research

import {
  buildRagUrl,
  DEFAULT_RAG_API_URL,
  RAG_API_BASE_URL,
  RAG_PROVIDER_MODE,
  RAG_WS_URL,
  USE_REMOTE_RAG,
  USE_RAG_PROXY,
} from './rag-config'
import {
  getLocalResearchHealth,
  runLocalDraftCheck,
  runLocalResearch,
} from './local-legal-research'
import { getErrorMessage } from './rag-unavailable'

const HEALTH_CHECK_TIMEOUT_MS = 20000
const STANDARD_QUERY_TIMEOUT_MS = 30000
const DEEP_SEARCH_QUERY_TIMEOUT_MS = 90000
const DRAFT_CHECK_TIMEOUT_MS = 30000

async function readTextSafely(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

async function extractErrorDetail(response: Response): Promise<string> {
  const text = (await readTextSafely(response)).trim()

  if (!text) {
    return 'No response body'
  }

  try {
    const parsed = JSON.parse(text) as { detail?: string }

    if (typeof parsed?.detail === 'string' && parsed.detail.trim().length > 0) {
      return parsed.detail.trim()
    }
  } catch {
    return text.slice(0, 250)
  }

  return `Unexpected response: ${text.slice(0, 250)}`
}

// Debug: Log the API URL being used (only in development)
if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  console.log('RAG API Configuration:')
  console.log('- Provider Mode:', RAG_PROVIDER_MODE)
  console.log('- Use Proxy:', USE_RAG_PROXY)
  console.log('- Base URL:', RAG_API_BASE_URL || '(unconfigured)')
  console.log('- WS URL:', RAG_WS_URL || '(unconfigured)')
  console.log('- Backend URL:', process.env.NEXT_PUBLIC_RAG_API_URL?.trim() || DEFAULT_RAG_API_URL || '(unconfigured)')
}

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

// Standard RAG Query
export interface RAGQuery {
  query: string
  user_id?: string
  use_deep_search?: boolean
}

// Standard RAG Response
export interface RAGResponse {
  status: 'completed' | 'no_results' | 'error'
  query: string
  summary: string
  search_queries_used?: string[]
  documents_found?: number
  processing_stages?: {
    query_generator: string
    search_executor: string
    deep_search_orchestrator?: string
    summarizer: string
  }
  deep_search_used?: boolean
  processing_time_seconds?: number
  provider_mode?: 'remote-rag' | 'local-providerless'
  fallback_used?: boolean
  fallback_reason?: string
  confidence_score?: number
  /**
   * Strongest bundled compliance-framework id detected by the local research
   * engine (PRD P2-2 follow-up), matching the framework rendered in the
   * report body. Absent on remote-RAG and older cached/persisted responses;
   * consumers must treat absence as "fall back to fuzzy inference", never as
   * "no framework".
   */
  matched_framework_id?: string
  /** All detected framework ids, strongest first (at most two today). */
  matched_framework_ids?: string[]
  retrieval_metadata?: {
    result_limit: number
    total_candidates: number
    top_score: number
    score_threshold: number
    citation_numbers: string[]
    known_citation_numbers?: string[]
    unknown_citation_numbers?: string[]
    source_type_counts?: Record<string, number>
    provenance_coverage?: Record<string, number>
    relation_paths?: Array<{
      source: string
      relation_type: string
      target: string
      label: string
    }>
    coverage_warnings?: string[]
    local_corpus_limitations?: string[]
    processing_ms?: number
  }
  matched_documents?: Array<{
    title: string
    statute: string
    source_name: string
    source_url: string
    relevance_score: number
    matched_terms: string[]
    support_level?: 'direct' | 'related' | 'framework'
    authority_type?: string
    source_tier?: string
    source_last_verified?: string
    provenance_status?: string
    evidence_anchors?: Array<{
      label: string
      supports: string[]
      note: string
    }>
    related_authorities?: Array<{
      statute: string
      title: string
      relation_type: string
      label: string
    }>
    supporting_fields?: string[]
  }>
}

// Draft Checker Request
export interface DraftCheckerRequest {
  draft_markdown: string
  user_id?: string
  include_summary?: boolean
}

// Draft Checker Finding
export interface Finding {
  category: 'conflict' | 'alignment' | 'gap' | 'compliant'
  status: 'green' | 'amber' | 'red'
  title: string
  description: string
  references: string[]
  recommendation: string
  severity_score: number
}

// Draft Checker Response
export interface DraftAnalysis {
  status: 'completed' | 'error'
  draft_title: string
  total_findings: number
  green_count: number
  amber_count: number
  red_count: number
  green_findings: Finding[]
  amber_findings: Finding[]
  red_findings: Finding[]
  overall_assessment: string
  compliance_score: number
  keywords_extracted?: number
  documents_searched?: number
  chunks_analyzed?: number
  processing_time_seconds: number
  summary?: string
}

export interface DraftCheckerResponse {
  status: 'success' | 'error'
  timestamp: string
  analysis: DraftAnalysis
  error?: string
}

// Health Response
export interface HealthResponse {
  status: string
  service: string
  provider_mode?: 'remote-rag' | 'local-providerless'
  degraded?: boolean
  fallback_reason?: string
}

// WebSocket Event
export interface WebSocketEvent {
  stage: 'query_generation' | 'search' | 'summarization' | 'deep_search'
  status: 'started' | 'in_progress' | 'completed' | 'error'
  message: string
  timestamp?: string
  data?: {
    queries_generated?: number
    documents_found?: number
    summary?: string
  }
}

// ============================================================================
// STANDARD RAG API (with optional Deep Search)
// ============================================================================

/**
 * Query the RAG API for Philippine legislation research
 * @param params - Query parameters including optional deep_search flag
 * @returns RAG response with summary and metadata
 */
export async function queryRAG(params: RAGQuery): Promise<RAGResponse> {
  const controller = new AbortController()
  const timeoutMs = params.use_deep_search ? DEEP_SEARCH_QUERY_TIMEOUT_MS : STANDARD_QUERY_TIMEOUT_MS
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

  if (!params.query.trim()) {
    throw new Error('Query is required.')
  }

  if (!USE_REMOTE_RAG) {
    return runLocalResearch(params)
  }

  try {
    const url = buildRagUrl('/api/research/rag-summary')

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params),
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-cache',
    })

    clearTimeout(timeoutId)

    if (!response.ok) {
      const detail = await extractErrorDetail(response)
      throw new Error(`API Error ${response.status}: ${detail}`)
    }

    const data: RAGResponse = await response.json()
    return {
      ...data,
      provider_mode: data.provider_mode || 'remote-rag',
      fallback_used: data.fallback_used || false,
    }
  } catch (error) {
    clearTimeout(timeoutId)
    const fallbackReason = getErrorMessage(error) || 'Unknown remote provider error'

    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return runLocalResearch(
          params,
          `Remote RAG request timed out after ${Math.round(timeoutMs / 1000)} seconds.`
        )
      }

      if (error.message.includes('Failed to fetch')) {
        return runLocalResearch(
          params,
          `Cannot connect to RAG API at ${RAG_API_BASE_URL}.`
        )
      }
    }

    console.warn('Remote RAG provider unavailable; using local providerless research.', fallbackReason)
    return runLocalResearch(params, fallbackReason)
  }
}

// ============================================================================
// DRAFT CHECKER API
// ============================================================================

/**
 * Check legislation draft for conflicts and compliance issues
 * @param params - Draft markdown and options
 * @returns Analysis with color-coded findings (green/amber/red)
 */
export async function checkDraft(params: DraftCheckerRequest): Promise<DraftCheckerResponse> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), DRAFT_CHECK_TIMEOUT_MS)

  if (!params.draft_markdown.trim()) {
    return runLocalDraftCheck(params)
  }

  if (!USE_REMOTE_RAG) {
    return runLocalDraftCheck(params)
  }

  try {
    const url = buildRagUrl('/api/legislation/draft-checker')

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params),
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-cache',
    })

    clearTimeout(timeoutId)

    if (!response.ok) {
      const detail = await extractErrorDetail(response)
      throw new Error(`API Error ${response.status}: ${detail}`)
    }

    const data: DraftCheckerResponse = await response.json()
    return data
  } catch (error) {
    clearTimeout(timeoutId)
    const fallbackReason = getErrorMessage(error) || 'Unknown remote draft-checker error'

    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return runLocalDraftCheck(
          params,
          `Remote Draft Checker timed out after ${Math.round(DRAFT_CHECK_TIMEOUT_MS / 1000)} seconds.`
        )
      }

      if (error.message.includes('Failed to fetch')) {
        return runLocalDraftCheck(
          params,
          `Cannot connect to Draft Checker API at ${RAG_API_BASE_URL}.`
        )
      }
    }

    console.warn('Remote Draft Checker unavailable; using local providerless draft checks.', fallbackReason)
    return runLocalDraftCheck(params, fallbackReason)
  }
}

// ============================================================================
// HEALTH CHECKS
// ============================================================================

/**
 * Check RAG API health status
 */
export async function checkRAGHealth(): Promise<HealthResponse> {
  if (!USE_REMOTE_RAG) {
    return getLocalResearchHealth()
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS)

  try {
    const url = buildRagUrl('/api/research/health')

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-cache',
    })

    clearTimeout(timeoutId)

    if (!response.ok) {
      const detail = await extractErrorDetail(response)
      throw new Error(`Health check failed with status ${response.status}: ${detail}`)
    }

    return await response.json()
  } catch (error) {
    clearTimeout(timeoutId)
    const fallbackReason = getErrorMessage(error) || 'Unknown remote health-check error'

    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return getLocalResearchHealth('Remote RAG health check timed out after 20 seconds.')
      }

      if (error.message.includes('Failed to fetch')) {
        return getLocalResearchHealth(`Cannot connect to RAG API at ${RAG_API_BASE_URL}.`)
      }
    }

    console.warn('Remote RAG health check unavailable; local providerless research is ready.', fallbackReason)
    return getLocalResearchHealth(fallbackReason)
  }
}

/**
 * Check Draft Checker API health status
 */
export async function checkDraftCheckerHealth(): Promise<HealthResponse> {
  if (!USE_REMOTE_RAG) {
    return getLocalResearchHealth()
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS)

  try {
    const url = buildRagUrl('/api/legislation/draft-checker/health')

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-cache',
    })

    clearTimeout(timeoutId)

    if (!response.ok) {
      const detail = await extractErrorDetail(response)
      throw new Error(`Health check failed with status ${response.status}: ${detail}`)
    }

    return await response.json()
  } catch (error) {
    clearTimeout(timeoutId)
    const fallbackReason = getErrorMessage(error) || 'Unknown remote draft-checker health error'

    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        return getLocalResearchHealth('Remote Draft Checker health check timed out after 20 seconds.')
      }

      if (error.message.includes('Failed to fetch')) {
        return getLocalResearchHealth(`Cannot connect to Draft Checker API at ${RAG_API_BASE_URL}.`)
      }
    }

    console.warn('Remote Draft Checker health check unavailable; local providerless checks are ready.', fallbackReason)
    return getLocalResearchHealth(fallbackReason)
  }
}

// ============================================================================
// WEBSOCKET STREAMING
// ============================================================================

/**
 * WebSocket client for real-time RAG updates
 */
export class RAGWebSocket {
  private ws: WebSocket | null = null
  private onMessage: ((event: WebSocketEvent) => void) | null = null
  private onError: ((error: unknown) => void) | null = null
  private onOpen: (() => void) | null = null
  private onClose: (() => void) | null = null
  private wsUrl: string

  constructor() {
    this.wsUrl = RAG_WS_URL
  }

  connect(
    onMessage: (event: WebSocketEvent) => void,
    onError?: (error: unknown) => void,
    onOpen?: () => void,
    onClose?: () => void
  ) {
    this.onMessage = onMessage
    this.onError = onError || null
    this.onOpen = onOpen || null
    this.onClose = onClose || null

    if (!USE_REMOTE_RAG || !this.wsUrl) {
      const reason = !USE_REMOTE_RAG
        ? 'RAG WebSocket disabled in local-providerless mode.'
        : 'RAG WebSocket URL is not configured.'
      console.warn(reason)
      this.onError?.(new Error(reason))
      return
    }

    try {
      this.ws = new WebSocket(`${this.wsUrl}/api/research/ws/rag-summary`)

      this.ws.onopen = () => {
        console.log('RAG WebSocket connected')
        this.onOpen?.()
      }

      this.ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as WebSocketEvent
          this.onMessage?.(data)
        } catch (error) {
          console.error('WebSocket message parse error:', error)
        }
      }

      this.ws.onerror = (error) => {
        console.warn('RAG WebSocket error:', error)
        this.onError?.(error)
      }

      this.ws.onclose = () => {
        console.log('RAG WebSocket disconnected')
        this.onClose?.()
      }
    } catch (error) {
      console.error('WebSocket connection error:', error)
      this.onError?.(error)
    }
  }

  sendQuery(query: string, userId?: string, useDeepSearch?: boolean) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ 
        query, 
        user_id: userId, 
        use_deep_search: useDeepSearch 
      }))
    } else {
      console.error('WebSocket not connected')
    }
  }

  disconnect() {
    if (this.ws) {
      this.onMessage = null
      this.onError = null
      this.onOpen = null
      this.onClose = null
      this.ws.close()
      this.ws = null
    }
  }

  isConnecting(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.CONNECTING
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }
}

// ============================================================================
// SAMPLE DATA
// ============================================================================

export const SAMPLE_QUERIES = [
  'What is RA 9003 and its main requirements?',
  'What are workplace safety requirements in Philippines?',
  'Tell me about environmental protection laws',
  'What legislation covers solid waste management?',
  'What is the Data Privacy Act of 2012?',
  'What are the requirements for business permits?',
  'What laws govern labor and employment?',
  'What is RA 10173 about?',
  'What safeguards apply under RA 12009 for LGU procurement?',
  'What does RA 11032 require for permit processing timelines?',
  'How should online fraud reports be handled under RA 10175?',
  'What consumer warranty and labeling controls apply under RA 7394?',
]

export const SAMPLE_DRAFT = `# Solid Waste Management Compliance Act 2025

## Purpose
Establish comprehensive waste management procedures for all establishments.

## Key Requirements
- Source segregation mandatory for all waste generators
- Monthly reporting to DENR required
- Collection centers must be within 5km of residential areas

## Penalties
- Non-compliance: PHP 5,000-50,000
- Failure to report: PHP 2,000 per month
- Repeat violations: License suspension

## Implementation Timeline
- Phase 1: Metro Manila (6 months)
- Phase 2: Major cities (12 months)
- Phase 3: All municipalities (24 months)
`
