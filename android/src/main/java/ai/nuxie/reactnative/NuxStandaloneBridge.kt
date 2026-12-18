package ai.nuxie.reactnative

import ai.nuxie.nux.NuxAppAdapter
import ai.nuxie.nux.NuxCachePolicy
import ai.nuxie.nux.NuxColorSchemeMode
import ai.nuxie.nux.NuxConfiguration
import ai.nuxie.nux.NuxDefaultAppAdapter
import ai.nuxie.nux.NuxError
import ai.nuxie.nux.NuxExternHandler
import ai.nuxie.nux.NuxExternKey
import ai.nuxie.nux.NuxExternResult
import ai.nuxie.nux.NuxFailureCode
import ai.nuxie.nux.NuxLoader
import ai.nuxie.nux.NuxOutcome
import ai.nuxie.nux.NuxPlayBillingAdapter
import ai.nuxie.nux.NuxPresentationHandle
import ai.nuxie.nux.NuxPresentationMode
import ai.nuxie.nux.NuxPresenter
import ai.nuxie.nux.NuxPublicKey
import ai.nuxie.nux.NuxSource
import ai.nuxie.nux.NuxStoreDelegate
import ai.nuxie.nux.NuxStoreError
import ai.nuxie.nux.NuxStoreOffer
import ai.nuxie.nux.NuxStoreOfferKind
import ai.nuxie.nux.NuxStoreProduct
import ai.nuxie.nux.NuxStorePurchaseStatus
import ai.nuxie.nux.NuxSurfaceView
import ai.nuxie.nux.NuxTrustPolicy
import ai.nuxie.nux.NuxValue
import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import java.io.File
import java.util.Collections
import java.util.IdentityHashMap
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

internal object NuxStandaloneBridge {
  private sealed interface ActiveSession {
    data class Modal(
      val handle: NuxPresentationHandle,
      val useDefaultAppAdapter: Boolean,
      val storeMode: String,
    ) : ActiveSession

    data class Inline(
      val view: NuxSurfaceView,
      val storeMode: String,
      val storeDelegate: NuxStoreDelegate?,
    ) : ActiveSession
  }

  private sealed interface PendingInlineOp {
    data class UpdateResources(val resources: Map<String, NuxValue>) : PendingInlineOp
    data class SetColorScheme(val mode: NuxColorSchemeMode) : PendingInlineOp
    data class UpdateHandlers(val handlersJson: String) : PendingInlineOp
    data class Dismiss(val reason: String?) : PendingInlineOp
  }

  private data class Pending<T>(
    val sessionId: String,
    val deferred: CompletableDeferred<T>,
  )

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val emitters = ConcurrentHashMap<String, (String) -> Unit>()
  private val sessionEmitters = ConcurrentHashMap<String, String>()
  private val sessions = ConcurrentHashMap<String, ActiveSession>()
  private val pendingInlineOps = ConcurrentHashMap<String, MutableList<PendingInlineOp>>()
  private val inlineViews = ConcurrentHashMap<String, NuxSurfaceView>()
  private val viewSessionIds: MutableMap<NuxSurfaceView, String> =
    Collections.synchronizedMap(IdentityHashMap())
  private val callbackLock = Any()
  private val invalidatedSessions = LinkedHashSet<String>()
  private val pendingExterns = ConcurrentHashMap<String, Pending<NuxExternResult>>()
  private val pendingStoreProducts =
    ConcurrentHashMap<String, Pending<Result<NuxStoreProduct?>>>()
  private val pendingStoreHas = ConcurrentHashMap<String, Pending<Result<Boolean>>>()
  private val pendingStoreStatuses =
    ConcurrentHashMap<String, Pending<NuxStorePurchaseStatus>>()

  @Volatile
  private var appContext: Context? = null

  @Volatile
  private var cachedLoader: NuxLoader? = null

  fun registerEmitter(context: Context, emitter: (String) -> Unit): String {
    val applicationContext = context.applicationContext ?: context
    appContext = applicationContext
    if (cachedLoader == null) {
      cachedLoader = NuxLoader(applicationContext)
    }
    val token = UUID.randomUUID().toString()
    emitters[token] = emitter
    return token
  }

  private fun markSessionInvalidatedLocked(sessionId: String) {
    if (invalidatedSessions.add(sessionId) && invalidatedSessions.size > 256) {
      val iterator = invalidatedSessions.iterator()
      if (iterator.hasNext()) {
        iterator.next()
        iterator.remove()
      }
    }
  }

  private fun isSessionCallbackInvalidatedLocked(sessionId: String): Boolean =
    emitters.isEmpty() || invalidatedSessions.contains(sessionId)

  fun unregisterEmitter(token: String) {
    emitters.remove(token)
    val owned = ArrayList<String>()
    val iter = sessionEmitters.entries.iterator()
    while (iter.hasNext()) {
      val entry = iter.next()
      if (entry.value == token) {
        owned.add(entry.key)
        iter.remove()
      }
    }
    synchronized(callbackLock) {
      for (sid in owned) {
        markSessionInvalidatedLocked(sid)
      }
    }
    if (emitters.isEmpty()) {
      cancelAll("runtime_invalidated")
    } else if (owned.isNotEmpty()) {
      for (sid in owned) {
        pendingInlineOps.remove(sid)
        cancelPending(sid, "runtime_invalidated")
        val removed = sessions.remove(sid)
        when (removed) {
          is ActiveSession.Modal -> scope.launch { runCatching { removed.handle.teardown() } }
          is ActiveSession.Inline -> disposeView(sid)
          null -> if (inlineViews.containsKey(sid)) disposeView(sid)
        }
      }
    }
  }

  private fun loaderFor(context: Context?): NuxLoader {
    val ctx = context?.applicationContext ?: context ?: appContext
    return cachedLoader ?: NuxLoader(ctx).also { if (ctx != null) cachedLoader = it }
  }

  private fun emitStandaloneEvent(name: String, payload: JSONObject) {
    val envelope = JSONObject()
      .put("standalone", true)
      .put("name", name)
      .put("payload", payload)
      .toString()
    val sessionId = payload.optString("sessionId", "").takeIf { it.isNotEmpty() }
    val ownerToken = sessionId?.let { sessionEmitters[it] }
    scope.launch {
      val direct = ownerToken?.let { emitters[it] }
      if (direct != null) {
        runCatching { direct(envelope) }
      } else {
        for (emitter in emitters.values) {
          runCatching { emitter(envelope) }
        }
      }
    }
  }

  suspend fun preload(context: Context, sourceJson: String) {
    val source = parseSource(JSONObject(sourceJson))
    loaderFor(context).load(source, context.applicationContext ?: context)
  }

  fun present(activity: Activity?, startPayloadJson: String, emitterToken: String? = null) {
    val hostActivity = activity?.takeUnless { it.isFinishing || it.isDestroyed }
      ?: throw NuxBridgeFailure(
        "noHostActivity",
        "No active Android Activity is available to present Nux.",
      )
    val parsed = parseSessionStart(JSONObject(startPayloadJson), hostActivity, isInline = false)
    if (emitterToken != null) {
      sessionEmitters[parsed.sessionId] = emitterToken
    }
    val handle = NuxPresenter.present(
      activity = hostActivity,
      source = parsed.source,
      configuration = parsed.configuration,
    )
    if (!parsed.outcomeFired.get()) {
      sessions[parsed.sessionId] = ActiveSession.Modal(
        handle = handle,
        useDefaultAppAdapter = parsed.useDefaultAppAdapter,
        storeMode = parsed.storeMode,
      )
    } else {
      sessionEmitters.remove(parsed.sessionId)
    }
  }

  fun registerInlineSession(sessionId: String, emitterToken: String?) {
    if (emitterToken != null) {
      sessionEmitters[sessionId] = emitterToken
    }
    if (!sessions.containsKey(sessionId)) {
      pendingInlineOps.putIfAbsent(sessionId, Collections.synchronizedList(ArrayList()))
    }
  }

  fun mountInlineView(view: NuxSurfaceView, startPayloadJson: String?) {
    unmountInlineView(view)
    if (startPayloadJson.isNullOrEmpty()) return
    try {
      val parsed = parseSessionStart(JSONObject(startPayloadJson), view.context, isInline = true)
      viewSessionIds[view] = parsed.sessionId
      inlineViews[parsed.sessionId] = view
      if (!parsed.outcomeFired.get()) {
        sessions[parsed.sessionId] = ActiveSession.Inline(
          view = view,
          storeMode = parsed.storeMode,
          storeDelegate = parsed.storeDelegate,
        )
      }
      view.load(parsed.source, parsed.configuration)
      val queued = pendingInlineOps.remove(parsed.sessionId)
      if (!queued.isNullOrEmpty() && !parsed.outcomeFired.get()) {
        val snapshot = synchronized(queued) { queued.toList() }
        replayPendingInlineOps(parsed.sessionId, snapshot)
      }
    } catch (error: Throwable) {
      val sessionId = runCatching {
        JSONObject(startPayloadJson).optString("sessionId", "").takeIf { it.isNotEmpty() }
      }.getOrNull()
      if (sessionId != null) {
        pendingInlineOps.remove(sessionId)
        val (code, message) = errorCodeAndMessage(error)
        emitStandaloneEvent(
          "nuxOutcome",
          JSONObject()
            .put("sessionId", sessionId)
            .put("kind", "failed")
            .put("errorCode", code)
            .put("errorMessage", message),
        )
      }
    }
  }

  private fun replayPendingInlineOps(sessionId: String, ops: List<PendingInlineOp>) {
    for (op in ops) {
      val active = sessions[sessionId] as? ActiveSession.Inline ?: return
      when (op) {
        is PendingInlineOp.UpdateResources -> active.view.updateResources(op.resources)
        is PendingInlineOp.SetColorScheme -> active.view.setColorScheme(op.mode)
        is PendingInlineOp.UpdateHandlers -> runCatching { updateHandlers(sessionId, op.handlersJson) }
        is PendingInlineOp.Dismiss -> {
          scope.launch { runCatching { dismiss(sessionId, op.reason) } }
          return
        }
      }
    }
  }

  fun handleBackPress(sessionId: String): Boolean {
    val session = sessions[sessionId] as? ActiveSession.Inline ?: return false
    val view = session.view
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return view.isAttachedToWindow && view.isShown && view.handleBackPress()
    }
    val handled = AtomicBoolean(false)
    val latch = CountDownLatch(1)
    Handler(Looper.getMainLooper()).post {
      try {
        if (view.isAttachedToWindow && view.isShown) {
          handled.set(view.handleBackPress())
        }
      } finally {
        latch.countDown()
      }
    }
    latch.await(100L, TimeUnit.MILLISECONDS)
    return handled.get()
  }

  fun unmountInlineView(view: NuxSurfaceView) {
    val sessionId = viewSessionIds.remove(view)
    if (sessionId != null) {
      pendingInlineOps.remove(sessionId)
      sessions.remove(sessionId)
      sessionEmitters.remove(sessionId)
      val tracked = inlineViews.remove(sessionId)
      (tracked ?: view).teardown()
      cancelPending(sessionId, "view_disposed")
    } else {
      view.teardown()
    }
  }

  fun updateResources(sessionId: String, resourcesJson: String) {
    val resources = parseValueMap(JSONObject(resourcesJson))
    when (val session = sessions[sessionId]) {
      is ActiveSession.Modal -> session.handle.updateResources(resources)
      is ActiveSession.Inline -> session.view.updateResources(resources)
      null -> pendingInlineOps[sessionId]?.add(PendingInlineOp.UpdateResources(resources))
    }
  }

  fun setColorScheme(sessionId: String, colorScheme: String) {
    val mode = parseColorScheme(colorScheme)
    when (val session = sessions[sessionId]) {
      is ActiveSession.Modal -> session.handle.setColorScheme(mode)
      is ActiveSession.Inline -> session.view.setColorScheme(mode)
      null -> pendingInlineOps[sessionId]?.add(PendingInlineOp.SetColorScheme(mode))
    }
  }

  fun updateHandlers(sessionId: String, handlersJson: String) {
    val obj = JSONObject(handlersJson)
    val orderedKeys = uniqueOrderedKeys(
      parseWireExternKeys(obj.optJSONArray("sendKeys")),
      parseWireExternKeys(obj.optJSONArray("sourceKeys")),
    )
    val sendHandlers = makeExternHandlers(sessionId, "send", orderedKeys)
    val sourceHandlers = makeExternHandlers(sessionId, "source", orderedKeys)

    when (val session = sessions[sessionId]) {
      is ActiveSession.Modal -> {
        val useDefaultAppAdapter = obj.optBoolean("useDefaultAppAdapter", session.useDefaultAppAdapter)
        val storeMode = obj.optString("storeMode", session.storeMode)
        validateStoreMode(storeMode)
        if (useDefaultAppAdapter != session.useDefaultAppAdapter || storeMode != session.storeMode) {
          throw NuxBridgeFailure(
            "unsupportedOperation",
            "Android modal Nux presentations do not support changing app or store adapters after start.",
          )
        }
        session.handle.updateHandlers(sendHandlers, sourceHandlers)
      }
      is ActiveSession.Inline -> {
        val useDefaultAppAdapter = obj.optBoolean("useDefaultAppAdapter", true)
        val storeMode = obj.optString("storeMode", session.storeMode)
        validateStoreMode(storeMode)
        val appAdapter: NuxAppAdapter? = if (useDefaultAppAdapter) NuxDefaultAppAdapter() else null
        val storeDelegate = if (storeMode == session.storeMode) {
          session.storeDelegate
        } else {
          makeStoreDelegate(sessionId, storeMode).also { next ->
            sessions[sessionId] = session.copy(storeMode = storeMode, storeDelegate = next)
          }
        }
        session.view.updateAdapters(sendHandlers, sourceHandlers, appAdapter, storeDelegate)
      }
      null -> {
        if (obj.has("storeMode")) validateStoreMode(obj.optString("storeMode", "default"))
        pendingInlineOps[sessionId]?.add(PendingInlineOp.UpdateHandlers(handlersJson))
      }
    }
  }

  suspend fun dismiss(sessionId: String, reason: String?) {
    when (val session = sessions[sessionId]) {
      is ActiveSession.Modal -> session.handle.dismiss(reason)
      is ActiveSession.Inline -> session.view.dismiss(reason)
      null -> {
        val pending = pendingInlineOps[sessionId]
        if (pending != null) {
          pending.add(PendingInlineOp.Dismiss(reason))
          return
        }
      }
    }
    sessions.remove(sessionId)
    cancelPending(sessionId, reason ?: "dismissed")
  }

  fun disposeView(sessionId: String) {
    pendingInlineOps.remove(sessionId)
    val removed = sessions.remove(sessionId)
    sessionEmitters.remove(sessionId)
    val view = inlineViews.remove(sessionId) ?: (removed as? ActiveSession.Inline)?.view
    if (view != null) {
      viewSessionIds.remove(view)
      scope.launch { runCatching { view.teardown() } }
    }
    cancelPending(sessionId, "view_disposed")
  }

  fun completeExternCall(requestId: String, resultJson: String) {
    pendingExterns.remove(requestId)?.deferred?.complete(parseExternResult(resultJson))
  }

  fun completeStoreProduct(requestId: String, responseJson: String) {
    pendingStoreProducts.remove(requestId)?.deferred?.complete(parseStoreProductResponse(responseJson))
  }

  fun completeStoreHas(requestId: String, responseJson: String) {
    pendingStoreHas.remove(requestId)?.deferred?.complete(parseStoreHasResponse(responseJson))
  }

  fun completeStoreStatus(requestId: String, status: String) {
    pendingStoreStatuses.remove(requestId)?.deferred?.complete(parseStorePurchaseStatus(status))
  }

  private fun cancelAll(reason: String) {
    val activeEntries = sessions.entries.toList()
    val activeSessions = activeEntries.map { it.value }
    val activeIds = HashSet<String>()
    activeEntries.forEach { activeIds.add(it.key) }
    activeIds.addAll(sessionEmitters.keys)
    activeIds.addAll(inlineViews.keys)
    sessions.clear()
    pendingInlineOps.clear()
    sessionEmitters.clear()
    val views = inlineViews.values.toList()
    inlineViews.clear()
    viewSessionIds.clear()
    val drainedExterns: List<Pending<NuxExternResult>>
    val drainedProducts: List<Pending<Result<NuxStoreProduct?>>>
    val drainedHas: List<Pending<Result<Boolean>>>
    val drainedStatuses: List<Pending<NuxStorePurchaseStatus>>
    synchronized(callbackLock) {
      for (sid in activeIds) {
        markSessionInvalidatedLocked(sid)
      }
      drainedExterns = pendingExterns.values.toList()
      pendingExterns.clear()
      drainedProducts = pendingStoreProducts.values.toList()
      pendingStoreProducts.clear()
      drainedHas = pendingStoreHas.values.toList()
      pendingStoreHas.clear()
      drainedStatuses = pendingStoreStatuses.values.toList()
      pendingStoreStatuses.clear()
    }
    for (session in activeSessions) {
      if (session is ActiveSession.Modal) {
        scope.launch { runCatching { session.handle.teardown() } }
      }
    }
    for (view in views) {
      scope.launch { runCatching { view.teardown() } }
    }
    drainedExterns.forEach {
      it.deferred.complete(
        NuxExternResult.Failure(
          code = NuxFailureCode.REFUSED,
          reason = reason,
          message = "React Native bridge detached.",
        ),
      )
    }
    drainedProducts.forEach {
      it.deferred.complete(Result.failure(NuxStoreError.Other(reason)))
    }
    drainedHas.forEach {
      it.deferred.complete(Result.failure(NuxStoreError.Other(reason)))
    }
    drainedStatuses.forEach {
      it.deferred.complete(NuxStorePurchaseStatus.FAILED)
    }
  }

  private fun cancelPending(sessionId: String, reason: String) {
    val externIter = pendingExterns.entries.iterator()
    while (externIter.hasNext()) {
      val entry = externIter.next()
      if (entry.value.sessionId == sessionId) {
        externIter.remove()
        entry.value.deferred.complete(
          NuxExternResult.Failure(
            code = NuxFailureCode.REFUSED,
            reason = reason,
            message = "Standalone Nux session ended.",
          ),
        )
      }
    }
    val prodIter = pendingStoreProducts.entries.iterator()
    while (prodIter.hasNext()) {
      val entry = prodIter.next()
      if (entry.value.sessionId == sessionId) {
        prodIter.remove()
        entry.value.deferred.complete(Result.failure(NuxStoreError.Other(reason)))
      }
    }
    val hasIter = pendingStoreHas.entries.iterator()
    while (hasIter.hasNext()) {
      val entry = hasIter.next()
      if (entry.value.sessionId == sessionId) {
        hasIter.remove()
        entry.value.deferred.complete(Result.failure(NuxStoreError.Other(reason)))
      }
    }
    val statusIter = pendingStoreStatuses.entries.iterator()
    while (statusIter.hasNext()) {
      val entry = statusIter.next()
      if (entry.value.sessionId == sessionId) {
        statusIter.remove()
        entry.value.deferred.complete(NuxStorePurchaseStatus.FAILED)
      }
    }
  }

  // MARK: - Extern & Store Callbacks

  private suspend fun invokeExtern(
    sessionId: String,
    kind: String,
    key: NuxExternKey,
    arguments: Map<String, NuxValue>,
  ): NuxExternResult {
    val requestId = UUID.randomUUID().toString()
    val deferred = CompletableDeferred<NuxExternResult>()
    val admitted = synchronized(callbackLock) {
      if (isSessionCallbackInvalidatedLocked(sessionId)) {
        false
      } else {
        pendingExterns[requestId] = Pending(sessionId, deferred)
        true
      }
    }
    if (!admitted) {
      return NuxExternResult.Failure(
        code = NuxFailureCode.REFUSED,
        reason = "runtime_invalidated",
        message = "React Native bridge detached.",
      )
    }
    val payload = JSONObject()
      .put("requestId", requestId)
      .put("sessionId", sessionId)
      .put("kind", kind)
      .put("name", key.name)
      .put("awaited", kind == "source")
      .put("arguments", encodeValueMap(arguments))
    if (key.library != null) payload.put("library", key.library)
    if (kind == "source") payload.put("expiresAtMs", System.currentTimeMillis() + 30_000L)
    emitStandaloneEvent("nuxExternCall", payload)
    return try {
      withTimeoutOrNull(30_000L) { deferred.await() }
        ?: NuxExternResult.Failure(
          code = NuxFailureCode.TIMEOUT,
          reason = "extern_timeout",
          message = "JavaScript handler for ${key.displayName} timed out.",
        )
    } finally {
      pendingExterns.remove(requestId)
    }
  }

  private suspend fun requestStoreProduct(
    sessionId: String,
    productId: String,
  ): NuxStoreProduct? {
    val requestId = UUID.randomUUID().toString()
    val deferred = CompletableDeferred<Result<NuxStoreProduct?>>()
    val admitted = synchronized(callbackLock) {
      if (isSessionCallbackInvalidatedLocked(sessionId)) {
        false
      } else {
        pendingStoreProducts[requestId] = Pending(sessionId, deferred)
        true
      }
    }
    if (!admitted) {
      throw NuxStoreError.Other("runtime_invalidated")
    }
    emitStandaloneEvent(
      "nuxStoreRequest",
      JSONObject()
        .put("requestId", requestId)
        .put("sessionId", sessionId)
        .put("operation", "product")
        .put("productId", productId)
        .put("expiresAtMs", System.currentTimeMillis() + 30_000L),
    )
    val result = try {
      withTimeoutOrNull(30_000L) { deferred.await() }
        ?: Result.failure(NuxStoreError.Timeout())
    } finally {
      pendingStoreProducts.remove(requestId)
    }
    return result.getOrThrow()
  }

  private suspend fun requestStoreHas(sessionId: String, productId: String): Boolean {
    val requestId = UUID.randomUUID().toString()
    val deferred = CompletableDeferred<Result<Boolean>>()
    val admitted = synchronized(callbackLock) {
      if (isSessionCallbackInvalidatedLocked(sessionId)) {
        false
      } else {
        pendingStoreHas[requestId] = Pending(sessionId, deferred)
        true
      }
    }
    if (!admitted) {
      throw NuxStoreError.Other("runtime_invalidated")
    }
    emitStandaloneEvent(
      "nuxStoreRequest",
      JSONObject()
        .put("requestId", requestId)
        .put("sessionId", sessionId)
        .put("operation", "has")
        .put("productId", productId)
        .put("expiresAtMs", System.currentTimeMillis() + 30_000L),
    )
    val result = try {
      withTimeoutOrNull(30_000L) { deferred.await() }
        ?: Result.failure(NuxStoreError.Timeout())
    } finally {
      pendingStoreHas.remove(requestId)
    }
    return result.getOrThrow()
  }

  private suspend fun requestStoreStatus(
    sessionId: String,
    operation: String,
    productId: String?,
  ): NuxStorePurchaseStatus {
    val requestId = UUID.randomUUID().toString()
    val deferred = CompletableDeferred<NuxStorePurchaseStatus>()
    val admitted = synchronized(callbackLock) {
      if (isSessionCallbackInvalidatedLocked(sessionId)) {
        false
      } else {
        pendingStoreStatuses[requestId] = Pending(sessionId, deferred)
        true
      }
    }
    if (!admitted) {
      return NuxStorePurchaseStatus.FAILED
    }
    val payload = JSONObject()
      .put("requestId", requestId)
      .put("sessionId", sessionId)
      .put("operation", operation)
      .put("expiresAtMs", System.currentTimeMillis() + 120_000L)
    if (productId != null) payload.put("productId", productId)
    emitStandaloneEvent("nuxStoreRequest", payload)
    return try {
      withTimeoutOrNull(120_000L) { deferred.await() } ?: NuxStorePurchaseStatus.FAILED
    } finally {
      pendingStoreStatuses.remove(requestId)
    }
  }

  // MARK: - Wire Decoding

  private data class ParsedSessionStart(
    val sessionId: String,
    val source: NuxSource,
    val configuration: NuxConfiguration,
    val useDefaultAppAdapter: Boolean,
    val storeMode: String,
    val storeDelegate: NuxStoreDelegate?,
    val outcomeFired: AtomicBoolean,
  )

  private fun parseSessionStart(
    payload: JSONObject,
    context: Context,
    isInline: Boolean,
  ): ParsedSessionStart {
    val sessionId = payload.optString("sessionId", "")
    if (sessionId.isEmpty()) {
      throw NuxBridgeFailure("invalidArgument", "Missing standalone sessionId.")
    }
    val sourceObj = payload.optJSONObject("source")
      ?: throw NuxBridgeFailure("invalidArgument", "Missing standalone source.")
    val source = parseSource(sourceObj)
    val resources = payload.optJSONObject("resources")?.let(::parseValueMap) ?: emptyMap()
    val startEvent = payload.optString("startEvent", "").takeIf { it.isNotEmpty() }
    val startArguments =
      payload.optJSONObject("startArguments")?.let(::parseValueMap) ?: emptyMap()
    val presentationMode = parsePresentationMode(payload.optString("presentationMode", "automatic"))
    if (!isInline && presentationMode == NuxPresentationMode.INLINE_ONLY) {
      throw NuxBridgeFailure(
        "unsupportedOperation",
        "Modal Nux.present does not support presentationMode 'inline_only'; use <NuxView> or 'automatic'/'native_modals'.",
      )
    }
    val colorScheme = parseColorScheme(payload.optString("colorScheme", "system"))
    val persistenceFile = payload.optString("persistencePath", "")
      .takeIf { it.isNotEmpty() }
      ?.let(::File)
    val useDefaultAppAdapter = payload.optBoolean("useDefaultAppAdapter", true)
    val storeMode = payload.optString("storeMode", "default")
    validateStoreMode(storeMode)
    val storeDelegate = makeStoreDelegate(sessionId, storeMode)
    val orderedKeys = uniqueOrderedKeys(
      parseWireExternKeys(payload.optJSONArray("sendKeys")),
      parseWireExternKeys(payload.optJSONArray("sourceKeys")),
    )
    val outcomeFired = AtomicBoolean(false)

    val configuration = NuxConfiguration(
      resources = resources,
      startEvent = startEvent,
      startArguments = startArguments,
      presentationMode = presentationMode,
      colorScheme = colorScheme,
      persistenceFile = persistenceFile,
      loader = loaderFor(context),
      app = if (useDefaultAppAdapter) NuxDefaultAppAdapter() else null,
      store = storeDelegate,
      sendHandlers = makeExternHandlers(sessionId, "send", orderedKeys),
      sourceHandlers = makeExternHandlers(sessionId, "source", orderedKeys),
      onOutcome = { outcome ->
        outcomeFired.set(true)
        sessions.remove(sessionId)
        cancelPending(sessionId, "session_ended")
        emitStandaloneEvent("nuxOutcome", encodeOutcomePayload(sessionId, outcome))
        sessionEmitters.remove(sessionId)
      },
    )
    return ParsedSessionStart(
      sessionId = sessionId,
      source = source,
      configuration = configuration,
      useDefaultAppAdapter = useDefaultAppAdapter,
      storeMode = storeMode,
      storeDelegate = storeDelegate,
      outcomeFired = outcomeFired,
    )
  }

  private fun uniqueOrderedKeys(
    first: List<NuxExternKey>,
    second: List<NuxExternKey>,
  ): List<NuxExternKey> {
    val result = LinkedHashSet<NuxExternKey>(first.size + second.size)
    result.addAll(first)
    result.addAll(second)
    return result.toList()
  }

  private fun validateStoreMode(storeMode: String) {
    if (storeMode != "default" && storeMode != "disabled" && storeMode != "custom") {
      throw NuxBridgeFailure("invalidArgument", "Unknown storeMode '$storeMode'.")
    }
  }

  private fun makeExternHandlers(
    sessionId: String,
    kind: String,
    keys: List<NuxExternKey>,
  ): Map<NuxExternKey, NuxExternHandler> {
    val handlers = LinkedHashMap<NuxExternKey, NuxExternHandler>(keys.size)
    for (key in keys) {
      handlers[key] = NuxExternHandler { arguments ->
        invokeExtern(sessionId, kind, key, arguments)
      }
    }
    return handlers
  }

  private fun makeStoreDelegate(sessionId: String, storeMode: String): NuxStoreDelegate? =
    when (storeMode) {
      "default" -> NuxPlayBillingAdapter()
      "disabled" -> null
      "custom" -> object : NuxStoreDelegate {
        override suspend fun product(id: String): NuxStoreProduct? =
          requestStoreProduct(sessionId, id)

        override suspend fun has(id: String): Boolean =
          requestStoreHas(sessionId, id)

        override suspend fun purchase(productId: String): NuxStorePurchaseStatus =
          requestStoreStatus(sessionId, "purchase", productId)

        override suspend fun restore(): NuxStorePurchaseStatus =
          requestStoreStatus(sessionId, "restore", null)
      }
      else -> throw NuxBridgeFailure("invalidArgument", "Unknown storeMode '$storeMode'.")
    }

  private fun parseSource(obj: JSONObject): NuxSource = when (val kind = obj.optString("kind", "")) {
    "app_bundle" -> {
      val name = obj.optString("name", "")
      if (name.isEmpty()) throw NuxBridgeFailure("invalidArgument", "Missing app_bundle name.")
      NuxSource.Asset(assetPath = name, trust = NuxTrustPolicy.AppBundle)
    }
    "directory" -> {
      val path = obj.optString("path", "")
      if (path.isEmpty()) throw NuxBridgeFailure("invalidArgument", "Missing directory path.")
      NuxSource.Directory(directory = File(path), trust = parseTrustPolicy(obj.optJSONObject("trust")))
    }
    "archive" -> {
      val path = obj.optString("path", "")
      if (path.isEmpty()) throw NuxBridgeFailure("invalidArgument", "Missing archive path.")
      NuxSource.Archive(file = File(path), trust = parseTrustPolicy(obj.optJSONObject("trust")))
    }
    "remote" -> {
      val url = obj.optString("url", "")
      if (url.isEmpty()) throw NuxBridgeFailure("invalidURL", "Missing remote NuxSource URL.")
      NuxSource.Remote(
        url = url,
        trust = parseTrustPolicy(obj.optJSONObject("trust")),
        cachePolicy = parseCachePolicy(obj.optString("cachePolicy", "cache_first_then_refresh")),
      )
    }
    else -> throw NuxBridgeFailure("invalidArgument", "Unsupported NuxSource kind '$kind'.")
  }

  private fun parseTrustPolicy(obj: JSONObject?): NuxTrustPolicy = when (val kind = obj?.optString("kind", "") ?: "") {
    "app_bundle" -> NuxTrustPolicy.AppBundle
    "development" -> NuxTrustPolicy.Development(allowLoopbackHttp = obj!!.optBoolean("allowLoopbackHttp", true))
    "unsigned_remote_unsafe" -> NuxTrustPolicy.UnsignedRemoteUnsafe
    "signed" -> {
      val rawKeys = obj!!.optJSONArray("publicKeys")
        ?: throw NuxBridgeFailure("invalidTrustPolicy", "Signed policy requires publicKeys.")
      val keys = ArrayList<NuxPublicKey>(rawKeys.length())
      for (i in 0 until rawKeys.length()) {
        val entry = rawKeys.getJSONObject(i)
        val id = entry.optString("id", "").takeIf { it.isNotEmpty() }
        keys.add(NuxPublicKey.parse(entry.optString("key", ""), id = id))
      }
      val bundleId = obj.optString("bundleId", "")
      val minimumVersion = if (obj.has("minimumVersion") && !obj.isNull("minimumVersion")) {
        obj.getLong("minimumVersion")
      } else {
        null
      }
      val enforceExpiration = obj.optBoolean("enforceExpiration", true)
      val clockSkewMs = obj.optLong("clockSkewToleranceMs", NuxTrustPolicy.Signed.DEFAULT_CLOCK_SKEW_MILLIS)
      val enforceMonotonic = obj.optBoolean("enforceMonotonicVersion", false)
      val trustDomain = if (obj.has("antiRollbackTrustDomain") && !obj.isNull("antiRollbackTrustDomain")) {
        val raw = obj.get("antiRollbackTrustDomain")
        raw as? String ?: throw NuxBridgeFailure(
          "invalidTrustPolicy",
          "Signed policy antiRollbackTrustDomain must be a string.",
        )
      } else {
        null
      }
      val watermarkFile = obj.optString("watermarkStoragePath", "").takeIf { it.isNotEmpty() }?.let(::File)
      NuxTrustPolicy.Signed(
        publicKeys = keys,
        bundleId = bundleId,
        minimumVersion = minimumVersion,
        enforceExpiration = enforceExpiration,
        clockSkewToleranceMillis = clockSkewMs,
        enforceMonotonicVersion = enforceMonotonic,
        watermarkStoreFile = watermarkFile,
        antiRollbackTrustDomain = trustDomain,
      )
    }
    else -> throw NuxBridgeFailure("invalidTrustPolicy", "Unknown NuxTrustPolicy kind '$kind'.")
  }

  private fun parseCachePolicy(value: String): NuxCachePolicy = when (value) {
    "cache_first_then_refresh" -> NuxCachePolicy.CACHE_FIRST_THEN_REFRESH
    "network_first_with_fallback" -> NuxCachePolicy.NETWORK_FIRST_WITH_FALLBACK
    "cache_only" -> NuxCachePolicy.CACHE_ONLY
    else -> throw NuxBridgeFailure("invalidArgument", "Unknown NuxCachePolicy '$value'.")
  }

  private fun parsePresentationMode(value: String): NuxPresentationMode = when (value) {
    "automatic" -> NuxPresentationMode.AUTOMATIC
    "inline_only" -> NuxPresentationMode.INLINE_ONLY
    "native_modals" -> NuxPresentationMode.NATIVE_MODALS
    else -> throw NuxBridgeFailure("invalidArgument", "Unknown NuxPresentationMode '$value'.")
  }

  private fun parseColorScheme(value: String): NuxColorSchemeMode = when (value) {
    "system" -> NuxColorSchemeMode.SYSTEM
    "light" -> NuxColorSchemeMode.LIGHT
    "dark" -> NuxColorSchemeMode.DARK
    else -> throw NuxBridgeFailure("invalidArgument", "Unknown NuxColorSchemeMode '$value'.")
  }

  private fun parseWireExternKeys(array: JSONArray?): List<NuxExternKey> {
    if (array == null) return emptyList()
    val result = ArrayList<NuxExternKey>(array.length())
    for (i in 0 until array.length()) {
      val entry = array.getJSONObject(i)
      val name = entry.optString("name", "")
      if (name.isEmpty()) throw NuxBridgeFailure("invalidArgument", "Extern key requires a non-empty name.")
      val library = entry.optString("library", "").takeIf { it.isNotEmpty() }
      result.add(NuxExternKey(library = library, name = name))
    }
    return result
  }

  private fun parseValueMap(obj: JSONObject): Map<String, NuxValue> {
    val result = LinkedHashMap<String, NuxValue>(obj.length())
    val iter = obj.keys()
    while (iter.hasNext()) {
      val k = iter.next()
      result[k] = parseValue(obj.getJSONObject(k), 0)
    }
    return result
  }

  private fun parseValue(obj: JSONObject, depth: Int): NuxValue {
    if (depth > 64) throw NuxBridgeFailure("invalidValue", "NuxValue exceeds maximum nesting depth.")
    return when (val tag = obj.optString("t", "")) {
      "null" -> NuxValue.Null
      "bool" -> NuxValue.Bool(obj.getBoolean("v"))
      "number" -> {
        val value = obj.getDouble("v")
        if (!value.isFinite()) throw NuxBridgeFailure("invalidValue", "Non-finite number in NuxValue.")
        NuxValue.Number(value)
      }
      "string" -> NuxValue.StringValue(obj.getString("v"))
      "duration_ms" -> NuxValue.DurationMillis(obj.getLong("v"))
      "moment_ms" -> NuxValue.MomentMillis(obj.getLong("v"))
      "list" -> {
        val arr = obj.getJSONArray("v")
        val items = ArrayList<NuxValue>(arr.length())
        for (i in 0 until arr.length()) items.add(parseValue(arr.getJSONObject(i), depth + 1))
        NuxValue.ListValue(items)
      }
      "record" -> {
        val fieldsObj = obj.getJSONObject("v")
        val fields = LinkedHashMap<String, NuxValue>(fieldsObj.length())
        val iter = fieldsObj.keys()
        while (iter.hasNext()) {
          val k = iter.next()
          fields[k] = parseValue(fieldsObj.getJSONObject(k), depth + 1)
        }
        NuxValue.Record(fields)
      }
      else -> throw NuxBridgeFailure("invalidValue", "Unknown tagged NuxValue tag '$tag'.")
    }
  }

  private fun encodeValue(value: NuxValue): JSONObject = when (value) {
    NuxValue.Null -> JSONObject().put("t", "null")
    is NuxValue.Bool -> JSONObject().put("t", "bool").put("v", value.value)
    is NuxValue.Number -> JSONObject().put("t", "number").put("v", if (value.value.isFinite()) value.value else 0.0)
    is NuxValue.StringValue -> JSONObject().put("t", "string").put("v", value.value)
    is NuxValue.DurationMillis -> JSONObject().put("t", "duration_ms").put("v", value.milliseconds)
    is NuxValue.MomentMillis -> JSONObject().put("t", "moment_ms").put("v", value.milliseconds)
    is NuxValue.ListValue -> {
      val arr = JSONArray()
      for (item in value.items) arr.put(encodeValue(item))
      JSONObject().put("t", "list").put("v", arr)
    }
    is NuxValue.Record -> {
      val obj = JSONObject()
      for ((k, v) in value.fields) obj.put(k, encodeValue(v))
      JSONObject().put("t", "record").put("v", obj)
    }
  }

  private fun encodeValueMap(values: Map<String, NuxValue>): JSONObject {
    val obj = JSONObject()
    for ((k, v) in values) obj.put(k, encodeValue(v))
    return obj
  }

  private fun parseExternResult(resultJson: String): NuxExternResult {
    val obj = runCatching { JSONObject(resultJson) }.getOrNull()
      ?: return NuxExternResult.Failure(NuxFailureCode.SHAPE, "invalid_extern_result", "Malformed extern result JSON.")
    return when (obj.optString("kind", "")) {
      "ok" -> {
        val valueObj = obj.optJSONObject("value")
        if (valueObj == null) {
          NuxExternResult.Ok(null)
        } else {
          runCatching { NuxExternResult.Ok(parseValue(valueObj, 0)) }
            .getOrElse { NuxExternResult.Failure(NuxFailureCode.SHAPE, "invalid_extern_value", it.message ?: "Malformed value.") }
        }
      }
      "fields" -> {
        val arr = obj.optJSONArray("fields")
          ?: return NuxExternResult.Failure(NuxFailureCode.SHAPE, "invalid_extern_fields", "Missing extern fields.")
        runCatching {
          val values = ArrayList<NuxValue>(arr.length())
          for (i in 0 until arr.length()) values.add(parseValue(arr.getJSONObject(i), 0))
          NuxExternResult.Fields(values)
        }.getOrElse {
          NuxExternResult.Failure(NuxFailureCode.SHAPE, "invalid_extern_fields", it.message ?: "Malformed fields.")
        }
      }
      else -> {
        val code = NuxFailureCode.entries.firstOrNull { it.wireValue == obj.optString("code", "") }
          ?: NuxFailureCode.ERROR
        NuxExternResult.Failure(
          code = code,
          reason = obj.optString("reason", "extern_failed"),
          message = obj.optString("message", "JavaScript extern handler failed."),
        )
      }
    }
  }

  private fun parseStoreProductResponse(json: String): Result<NuxStoreProduct?> {
    val obj = runCatching { JSONObject(json) }.getOrNull()
      ?: return Result.failure(NuxStoreError.Other("Malformed store product response."))
    val errorCode = obj.optString("errorCode", "").takeIf { it.isNotEmpty() }
    if (errorCode != null) {
      return Result.failure(parseStoreError(errorCode, obj.optString("errorMessage", "").takeIf { it.isNotEmpty() }))
    }
    if (!obj.optBoolean("found", false)) return Result.success(null)
    val raw = obj.optJSONObject("product") ?: return Result.success(null)
    val id = raw.optString("id", "").takeIf { it.isNotEmpty() } ?: return Result.success(null)
    val title = raw.optString("title", "")
    val price = raw.optString("price", "")
    val offer = raw.optJSONObject("offer")?.let { rawOffer ->
      val kind = NuxStoreOfferKind.entries.firstOrNull { it.wireValue == rawOffer.optString("kind", "") }
        ?: return@let null
      NuxStoreOffer(
        kind = kind,
        price = rawOffer.optString("price", "").takeIf { it.isNotEmpty() },
        period = rawOffer.optString("period", "").takeIf { it.isNotEmpty() },
        units = if (rawOffer.has("units") && !rawOffer.isNull("units")) rawOffer.getDouble("units") else null,
        periods = if (rawOffer.has("periods") && !rawOffer.isNull("periods")) rawOffer.getDouble("periods") else null,
        eligible = rawOffer.optBoolean("eligible", true),
      )
    }
    return Result.success(
      NuxStoreProduct(
        id = id,
        title = title,
        price = price,
        period = raw.optString("period", ""),
        perMonth = raw.optString("perMonth", "").takeIf { it.isNotEmpty() },
        owned = raw.optBoolean("owned", false),
        offer = offer,
      ),
    )
  }

  private fun parseStoreHasResponse(json: String): Result<Boolean> {
    val obj = runCatching { JSONObject(json) }.getOrNull()
      ?: return Result.failure(NuxStoreError.Other("Malformed store entitlement response."))
    val errorCode = obj.optString("errorCode", "").takeIf { it.isNotEmpty() }
    if (errorCode != null) {
      return Result.failure(parseStoreError(errorCode, obj.optString("errorMessage", "").takeIf { it.isNotEmpty() }))
    }
    return Result.success(obj.optBoolean("owned", false))
  }

  private fun parseStoreError(code: String, message: String?): NuxStoreError = when (code) {
    "offline" -> NuxStoreError.Offline(message ?: "You're offline.")
    "timeout" -> NuxStoreError.Timeout(message ?: "The store did not answer in time.")
    else -> NuxStoreError.Other(message ?: "Store lookup failed.")
  }

  private fun parseStorePurchaseStatus(raw: String): NuxStorePurchaseStatus =
    NuxStorePurchaseStatus.entries.firstOrNull { it.wireValue == raw }
      ?: NuxStorePurchaseStatus.FAILED

  private fun encodeOutcomePayload(sessionId: String, outcome: NuxOutcome): JSONObject =
    when (outcome) {
      NuxOutcome.Exited -> JSONObject().put("sessionId", sessionId).put("kind", "exited")
      is NuxOutcome.Dismissed -> JSONObject().put("sessionId", sessionId).put("kind", "dismissed").apply {
        if (outcome.reason != null) put("reason", outcome.reason)
      }
      is NuxOutcome.Failed -> {
        val (code, message) = errorCodeAndMessage(outcome.error)
        JSONObject()
          .put("sessionId", sessionId)
          .put("kind", "failed")
          .put("errorCode", code)
          .put("errorMessage", message)
      }
    }

  fun errorCodeAndMessage(error: Throwable): Pair<String, String> {
    if (error is NuxBridgeFailure) return error.code to (error.message ?: error.code)
    if (error is NuxError) {
      val code = when (error) {
        is NuxError.BundleNotFound -> "bundleNotFound"
        is NuxError.BoundaryEscape -> "outsideAppBundle"
        is NuxError.InvalidManifest -> "invalidManifest"
        is NuxError.InvalidTrustPolicy -> "invalidTrustPolicy"
        is NuxError.UnsupportedPlanFormat -> "unsupportedPlanFormat"
        is NuxError.UnsupportedEngineApi -> "unsupportedEngineApi"
        is NuxError.SignatureRequired -> "missingSignature"
        is NuxError.SignatureInvalid -> "invalidSignature"
        is NuxError.PublicKeyInvalid -> "invalidPublicKey"
        is NuxError.BundleIdMismatch -> "bundleIdMismatch"
        is NuxError.VersionRollback -> "rollbackRejected"
        is NuxError.ManifestExpired -> "expired"
        is NuxError.IntegrityMismatch -> "integrityMismatch"
        is NuxError.AssetNotFound -> "assetNotFound"
        is NuxError.UnsupportedMediaType -> "unsupportedMediaType"
        is NuxError.LimitExceeded -> "limitExceeded"
        is NuxError.InvalidArchive -> "invalidArchive"
        is NuxError.UntrustedFeature -> "untrustedFeature"
        is NuxError.NetworkError -> "networkError"
        is NuxError.Offline -> "offline"
        is NuxError.InvalidValue -> "invalidValue"
        is NuxError.StartFailed -> "startFailed"
        is NuxError.MachineFault -> error.code
        is NuxError.UnsupportedPlatform -> "unsupportedPlatform"
        is NuxError.IoError -> "ioError"
      }
      return code to (error.message ?: code)
    }
    return "nuxError" to (error.message ?: error.toString())
  }
}

internal class NuxBridgeFailure(val code: String, message: String) : IllegalStateException(message)
