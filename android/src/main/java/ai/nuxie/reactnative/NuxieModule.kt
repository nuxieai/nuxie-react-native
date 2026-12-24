package ai.nuxie.reactnative

import ai.nuxie.sdk.*
import ai.nuxie.sdk.billing.PurchaseHandlingMode
import ai.nuxie.sdk.billing.RestoreResult
import ai.nuxie.sdk.features.FeatureAccess
import ai.nuxie.sdk.features.FeatureInfo
import ai.nuxie.sdk.preview.PreviewSession
import ai.nuxie.sdk.preview.PreviewSessionException
import ai.nuxie.sdk.preview.PreviewSessionState
import ai.nuxie.sdk.webfunnel.WebClaimRedemptionResult
import ai.nuxie.sdk.webfunnel.WebFunnelException
import ai.nuxie.sdk.webfunnel.WebSession
import ai.nuxie.sdk.webfunnel.WebSessionRequest
import ai.nuxie.sdk.webfunnel.WebSessionStatus
import android.app.Activity
import android.content.Intent
import android.net.Uri
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import com.facebook.react.module.annotations.ReactModule
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

@ReactModule(name = NuxieModule.NAME)
class NuxieModule(private val context: ReactApplicationContext) : NativeNuxieSpec(context), LifecycleEventListener {
  companion object {
    const val NAME = "Nuxie"
    private const val BRIDGE_CONTRACT = 4
    private var owner = WeakReference<NuxieModule>(null)
    private var configurationKey: String? = null
  }
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var session: String? = null
  private var standaloneEmitterToken: String? = null
  private var snapshotJob: Job? = null
  private var previewJob: Job? = null
  private var handledIntentKey: String? = null
  private var identityTransitionEpoch: Long = 0L
  private var queuedIdentifiedId: String? = null
  @Volatile private var hostResumed: Boolean = false
  @Volatile private var latestIntent: Pair<WeakReference<Activity>, Intent>? = null
  private val activityEventListener = object : BaseActivityEventListener() {
    override fun onNewIntent(intent: Intent) {
      val current = context.currentActivity
      latestIntent = if (current != null) WeakReference(current) to intent else null
    }
  }
  private val cachedWebSessions = LinkedHashMap<String, WebSession>()
  private val purchases = NuxiePurchaseDelegateBridge(emitEvent = { name, value -> scope.launch { send(name, value) } })
  private val listener = object : NuxieListener {
    override fun featureAccessDidChange(featureId: String, oldAccess: FeatureAccess?, newAccess: FeatureAccess) {
      scope.launch {
        send("featureChange", mapOf(
          "featureId" to featureId,
          "oldValue" to oldAccess?.toWire(),
          "newValue" to newAccess.toWire(),
        ))
      }
    }
    override fun onAppActionRequested(sdk: Nuxie, action: AppAction) {
      scope.launch {
        send("appAction", mapOf("name" to action.name,
          "payload" to action.payload?.mapValues { (_, v) -> v.toWire() },
          "experience" to mapOf("experienceId" to action.experience.experienceId,
            "experienceVersion" to action.experience.experienceVersion)))
      }
    }
    override fun onWebClaimRedeemed(sdk: Nuxie, result: WebClaimRedemptionResult) {
      scope.launch {
        send("webClaimRedeemed", result.toWire() + ("identityGeneration" to Nuxie.features.snapshot.value.identityGeneration.toString()))
      }
    }
  }
  override fun getName() = NAME
  override fun initialize() {
    super.initialize()
    hostResumed = context.lifecycleState == LifecycleState.RESUMED
    context.addLifecycleEventListener(this)
    context.addActivityEventListener(activityEventListener)
    standaloneEmitterToken = NuxStandaloneBridge.registerEmitter(context) { json ->
      emitOnEvent(json)
    }
  }
  override fun onHostResume() {
    hostResumed = true
    NuxStandaloneBridge.updateHostActivity(context.currentActivity)
  }
  override fun onHostPause() { hostResumed = false }
  override fun onHostDestroy() {
    hostResumed = false
    latestIntent = null
    NuxStandaloneBridge.updateHostActivity(null)
  }
  override fun invalidate() {
    hostResumed = false
    context.removeLifecycleEventListener(this)
    context.removeActivityEventListener(activityEventListener)
    latestIntent = null
    standaloneEmitterToken?.let { NuxStandaloneBridge.unregisterEmitter(it) }
    standaloneEmitterToken = null
    scope.launch {
      snapshotJob?.cancel(); previewJob?.cancel(); purchases.cancelPending("runtime_invalidated")
      cachedWebSessions.clear(); handledIntentKey = null; identityTransitionEpoch += 1L; queuedIdentifiedId = null
      session = null
      if (owner.get() === this@NuxieModule) { owner.clear(); if (Nuxie.listener === listener) Nuxie.listener = null }
      scope.cancel()
    }
    super.invalidate()
  }
  private fun send(name: String, payload: Map<String, Any?>) {
    val attached = session ?: return
    emitOnEvent(JSONObject(mapOf("session" to attached, "name" to name, "payload" to payload)).toString())
  }
  private fun run(promise: Promise, attached: String? = null, block: suspend () -> Any?) {
    scope.launch {
      try {
        if (attached != null && (attached != session || owner.get() !== this@NuxieModule)) throw BridgeFailure("sessionExpired", "Configure Nuxie in this runtime first")
        promise.resolve(block())
      } catch (error: WebFunnelException) {
        val info = Arguments.createMap().apply {
          putBoolean("isWebFunnelError", true)
          putString("code", error.code)
          putString("message", error.message)
          putBoolean("isRetryable", error.isRetryable)
          error.statusCode?.let { putInt("statusCode", it) }
          error.manageUrl?.let { putString("manageUrl", it) }
          error.retryAfterMillis?.let { putDouble("retryAfterMs", it.toDouble()) }
        }
        promise.reject(error.code, error.message, error, info)
      } catch (error: PreviewSessionException) {
        promise.reject(error.toWireCode(), error.message, error)
      } catch (error: Exception) {
        val code = when (error) {
          is BridgeFailure -> error.code
          is NuxBridgeFailure -> error.code
          is ai.nuxie.nux.NuxError -> NuxStandaloneBridge.errorCodeAndMessage(error).first
          else -> "nativeError"
        }
        promise.reject(code, error.message, error)
      }
    }
  }
  override fun configure(configuration: String, promise: Promise) = run(promise) {
    if (!android.os.Build.SUPPORTED_ABIS.any { it == "arm64-v8a" || it == "x86_64" }) throw BridgeFailure("unsupportedArchitecture", "Nuxie requires a 64-bit Android device")
    val input = JSONObject(configuration)
    if (input.optInt("contract", -1) != BRIDGE_CONTRACT) throw BridgeFailure("incompatibleBridge", "Rebuild the app with the matching native SDK")
    val attached = input.getString("session")
    val apiKey = input.getString("apiKey")
    require(apiKey.isNotBlank() && attached.isNotBlank())
    input.remove("session")
    val key = JSONObject(input.toMap().toSortedMap()).toString()
    if (owner.get() != null && owner.get() !== this) throw BridgeFailure("engineAlreadyAttached", "Another runtime owns Nuxie")
    if (configurationKey != null && configurationKey != key) throw BridgeFailure("alreadyConfigured", "Shutdown before changing configuration")
    if (Nuxie.isSetup && configurationKey == null) throw BridgeFailure("alreadyConfigured", "Nuxie was configured outside React Native")
    owner = WeakReference(this); session = attached
    purchases.cancelPending("session_replaced"); snapshotJob?.cancel(); previewJob?.cancel(); cachedWebSessions.clear(); handledIntentKey = null; identityTransitionEpoch += 1L; queuedIdentifiedId = null
    try {
      val config = NuxieConfiguration(apiKey = apiKey).apply {
        environment = if (input.optString("environment") == "development") NuxieEnvironment.DEVELOPMENT else NuxieEnvironment.PRODUCTION
        logLevel = when(input.optString("logLevel")) {
          "verbose" -> LogLevel.VERBOSE; "debug" -> LogLevel.DEBUG; "info" -> LogLevel.INFO
          "error" -> LogLevel.ERROR; "none" -> LogLevel.NONE; else -> LogLevel.WARN
        }
        if (input.has("experiencesEnabled") && !input.isNull("experiencesEnabled")) {
          experiencesEnabled = input.getBoolean("experiencesEnabled")
        }
        if (input.has("redactSensitiveData") && !input.isNull("redactSensitiveData")) {
          redactSensitiveData = input.getBoolean("redactSensitiveData")
        }
        if (input.has("testStoreEnabled") && !input.isNull("testStoreEnabled")) {
          testStoreEnabled = input.getBoolean("testStoreEnabled")
        }
        previewMode = when (input.optString("previewMode")) {
          "enabled" -> NuxiePreviewMode.ENABLED
          "disabled" -> NuxiePreviewMode.DISABLED
          else -> NuxiePreviewMode.AUTOMATIC
        }
        if (input.has("previewOverlayEnabled") && !input.isNull("previewOverlayEnabled")) {
          previewOverlayEnabled = input.getBoolean("previewOverlayEnabled")
        }
        input.nullableString("previewUrlScheme")?.trim()?.takeIf { it.isNotEmpty() }?.let {
          previewUrlScheme = it
        }
        purchaseHandlingMode = if (input.optString("purchaseHandlingMode") == "observer") PurchaseHandlingMode.APP_MANAGED else PurchaseHandlingMode.NUXIE_MANAGED
        purchaseDelegate = if (input.optBoolean("externalBilling")) purchases else null
      }
      if ((context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
        context.currentActivity?.intent?.getStringExtra("NUXIE_RN_API_ENDPOINT")?.let {
          config.testingOverrides.apiEndpoint = java.net.URL(it)
        }
      }
      Nuxie.listener = listener
      if (Nuxie.isSetup) Nuxie.setPurchaseDelegate(config.purchaseDelegate)
      else Nuxie.setup(context.currentActivity ?: context, config)
      queuedIdentifiedId = if (Nuxie.isIdentified) Nuxie.distinctId.trim().takeIf { it.isNotEmpty() } else null
      configurationKey = key
      var lastPreviewRuntimeKey: String? = null
      var lastEmittedPreviewState: PreviewSessionState? = null
      fun emitPreviewIfChanged(state: PreviewSessionState, replaySnapshotOnTransition: Boolean) {
        if (session != attached) return
        if (lastEmittedPreviewState == state) return
        val nextRuntimeKey = state.runtimeTransitionKey()
        val runtimeChanged = lastPreviewRuntimeKey != null && lastPreviewRuntimeKey != nextRuntimeKey
        if (runtimeChanged) {
          cachedWebSessions.clear()
          identityTransitionEpoch += 1L
          queuedIdentifiedId = if (Nuxie.isIdentified) Nuxie.distinctId.trim().takeIf { it.isNotEmpty() } else null
        }
        lastPreviewRuntimeKey = nextRuntimeKey
        lastEmittedPreviewState = state
        send(
          "previewSessionState",
          state.toWire() + mapOf(
            "isIdentified" to Nuxie.isIdentified,
            "distinctId" to Nuxie.distinctId,
            "identityGeneration" to Nuxie.features.snapshot.value.identityGeneration.toString(),
          ),
        )
        if (runtimeChanged && replaySnapshotOnTransition && state !is PreviewSessionState.Ended) {
          send("features", Nuxie.features.snapshot.value.toWire())
        }
      }
      previewJob = scope.launch {
        Nuxie.previewSessionState.collect { state ->
          emitPreviewIfChanged(state, replaySnapshotOnTransition = true)
        }
      }
      snapshotJob = scope.launch {
        Nuxie.features.snapshot.collect { value ->
          if (session != attached) return@collect
          val currentPreview = Nuxie.previewSessionState.value
          emitPreviewIfChanged(currentPreview, replaySnapshotOnTransition = false)
          if (currentPreview is PreviewSessionState.Ended) return@collect
          send("features", value.toWire())
        }
      }
      JSONObject(mapOf("session" to attached, "contract" to BRIDGE_CONTRACT, "nativeVersion" to Nuxie.version,
        "isIdentified" to Nuxie.isIdentified, "distinctId" to Nuxie.distinctId,
        "snapshot" to Nuxie.features.snapshot.value.toWire(),
        "previewState" to Nuxie.previewSessionState.value.toWire())).toString()
    } catch (error: Exception) {
      if (!Nuxie.isSetup) { snapshotJob?.cancel(); previewJob?.cancel(); owner.clear(); session = null; if (Nuxie.listener === listener) Nuxie.listener = null }
      throw error
    }
  }
  override fun shutdown(session: String, promise: Promise) = run(promise, session) {
    snapshotJob?.cancel(); previewJob?.cancel(); purchases.cancelPending("shutdown"); cachedWebSessions.clear(); handledIntentKey = null; identityTransitionEpoch += 1L; queuedIdentifiedId = null
    Nuxie.shutdownAndAwait()
    if (Nuxie.listener === listener) Nuxie.listener = null
    this.session = null; owner.clear(); configurationKey = null; null
  }
  override fun identify(session: String, customerId: String, properties: String, promise: Promise) = run(promise, session) {
    val normalizedId = customerId.trim()
    if (normalizedId.isEmpty()) throw BridgeFailure("invalidArgument", "customerId must not be blank")
    val options = JSONObject(properties)
    if (queuedIdentifiedId != normalizedId) {
      queuedIdentifiedId = normalizedId
      cachedWebSessions.clear()
      identityTransitionEpoch += 1L
    }
    Nuxie.identify(customerId, options.optJSONObject("properties")?.toMap(), options.optJSONObject("propertiesSetOnce")?.toMap()); null
  }
  override fun reset(session: String, promise: Promise) = run(promise, session) {
    val prevQueuedId = queuedIdentifiedId
    val resetEpoch = identityTransitionEpoch + 1L
    queuedIdentifiedId = null
    cachedWebSessions.clear()
    identityTransitionEpoch = resetEpoch
    try {
      Nuxie.reset()
    } catch (error: Throwable) {
      if (identityTransitionEpoch == resetEpoch) {
        queuedIdentifiedId = prevQueuedId
      }
      throw error
    }
    null
  }
  override fun getIdentity(session: String, promise: Promise) = run(promise, session) {
    JSONObject(mapOf("distinctId" to Nuxie.distinctId, "anonymousId" to Nuxie.anonymousId, "isIdentified" to Nuxie.isIdentified)).toString()
  }
  override fun trigger(session: String, event: String, properties: String, promise: Promise) = run(promise, session) { Nuxie.trigger(event, JSONObject(properties).toMap()); null }
  override fun dismiss(session: String, promise: Promise) = run(promise, session) { Nuxie.dismiss(); null }
  override fun navigate(session: String, url: String, promise: Promise) = run(promise, session) { Nuxie.navigate(url) }
  override fun canHandleWebClaimUrl(url: String, options: String, promise: Promise) = run(promise) {
    val param = JSONObject(options).nullableString("claimQueryParameter")
    Nuxie.canHandleWebClaimUrl(url, param)
  }
  override fun canHandlePreviewUrl(url: String, promise: Promise) = run(promise) {
    Nuxie.canHandlePreviewUrl(url)
  }
  override fun handleDeepLink(session: String, url: String, options: String, promise: Promise) = run(promise, session) {
    val param = JSONObject(options).nullableString("claimQueryParameter")
    val startEpoch = identityTransitionEpoch
    val result = try {
      Nuxie.handleDeepLink(url, param)
    } catch (error: WebFunnelException) {
      emitWebClaimFailureIfCurrent(session, startEpoch, error)
      throw error
    }
    JSONObject(mapOf("result" to result?.toWire())).toString()
  }
  override fun handleIntent(session: String, options: String, promise: Promise) = run(promise, session) {
    val activity = requireLiveActivity()
    val cached = latestIntent
    val intent = if (cached != null && cached.first.get() === activity) cached.second else activity.intent
    val intentKey = intent?.let { "${System.identityHashCode(it)}:${it.dataString ?: ""}" }
    if (intentKey != null && intentKey == handledIntentKey) {
      return@run JSONObject(mapOf("result" to null)).toString()
    }
    val param = JSONObject(options).nullableString("claimQueryParameter")
    val startEpoch = identityTransitionEpoch
    val result = try {
      Nuxie.handleIntent(intent, param)
    } catch (error: WebFunnelException) {
      emitWebClaimFailureIfCurrent(session, startEpoch, error)
      throw error
    }
    if (result != null && intentKey != null) {
      handledIntentKey = intentKey
    }
    JSONObject(mapOf("result" to result?.toWire())).toString()
  }
  override fun startPreviewSession(session: String, token: String, options: String, promise: Promise) = run(promise, session) {
    val deviceName = JSONObject(options).nullableString("deviceName")?.trim()?.takeIf { it.isNotEmpty() }
    val started = Nuxie.startPreviewSession(bootstrapToken = token, deviceName = deviceName)
    JSONObject(started.toWire()).toString()
  }
  override fun resetPreviewSession(session: String, options: String, promise: Promise) = run(promise, session) {
    val input = JSONObject(options)
    val resetClock = if (input.has("resetClock") && !input.isNull("resetClock")) input.getBoolean("resetClock") else true
    val updated = Nuxie.resetPreviewSession(resetClock = resetClock)
    JSONObject(updated.toWire()).toString()
  }
  override fun exitPreviewSession(session: String, promise: Promise) = run(promise, session) {
    Nuxie.exitPreviewSession()
    null
  }
  override fun redeemWebClaimUrl(session: String, url: String, options: String, promise: Promise) = run(promise, session) {
    val param = JSONObject(options).nullableString("claimQueryParameter")
    val startEpoch = identityTransitionEpoch
    val result = try {
      Nuxie.redeemWebClaim(Uri.parse(url), param)
    } catch (error: WebFunnelException) {
      emitWebClaimFailureIfCurrent(session, startEpoch, error)
      throw error
    } ?: throw WebFunnelException(
      code = "invalid_url",
      message = "URL does not carry a valid web claim token.",
      isRetryable = false,
    )
    JSONObject(result.toWire()).toString()
  }
  override fun redeemWebClaimToken(session: String, token: String, promise: Promise) = run(promise, session) {
    val startEpoch = identityTransitionEpoch
    val result = try {
      Nuxie.redeemWebClaim(token)
    } catch (error: WebFunnelException) {
      emitWebClaimFailureIfCurrent(session, startEpoch, error)
      throw error
    }
    JSONObject(result.toWire()).toString()
  }
  override fun prepareWebSession(session: String, request: String, promise: Promise) = run(promise, session) {
    val prepared = Nuxie.prepareWebSession(parseWebSessionRequest(JSONObject(request)))
    cacheWebSession(prepared)
    JSONObject(prepared.toWire()).toString()
  }
  override fun openPreparedWebSession(session: String, webSession: String, promise: Promise) = run(promise, session) {
    val activity = requireResumedActivity()
    val resolved = resolveWebSession(JSONObject(webSession))
    Nuxie.openWebSession(activity, resolved)
    null
  }
  override fun openWebSession(session: String, request: String, promise: Promise) = run(promise, session) {
    val activity = requireResumedActivity()
    val opened = Nuxie.openWebSession(activity, parseWebSessionRequest(JSONObject(request)))
    cacheWebSession(opened)
    JSONObject(opened.toWire()).toString()
  }
  override fun getWebSessionStatus(session: String, sessionId: String, promise: Promise) = run(promise, session) {
    JSONObject(Nuxie.getWebSessionStatus(sessionId).toWire()).toString()
  }
  override fun reconcilePendingWebSession(session: String, promise: Promise) = run(promise, session) {
    Nuxie.reconcilePendingWebSession()
    null
  }
  private fun emitWebClaimFailureIfCurrent(attached: String, startEpoch: Long, error: WebFunnelException) {
    if (session == attached && owner.get() === this && identityTransitionEpoch == startEpoch) {
      send("webClaimFailed", error.toWire() + ("identityGeneration" to Nuxie.features.snapshot.value.identityGeneration.toString()))
    }
  }
  private fun requireLiveActivity(): Activity {
    val activity = context.currentActivity
    if (activity == null || activity.isFinishing || activity.isDestroyed) {
      throw BridgeFailure("missingActivity", "A foreground Activity is required for this Web Funnel operation")
    }
    return activity
  }
  private fun requireResumedActivity(): Activity {
    val activity = requireLiveActivity()
    if (!hostResumed && context.lifecycleState != LifecycleState.RESUMED) {
      throw BridgeFailure("missingActivity", "A resumed foreground Activity is required to open a Web Surface Session")
    }
    return activity
  }
  private fun cacheWebSession(session: WebSession) {
    cachedWebSessions.remove(session.sessionId)
    cachedWebSessions[session.sessionId] = session
    while (cachedWebSessions.size > 64) {
      val oldest = cachedWebSessions.keys.firstOrNull() ?: break
      cachedWebSessions.remove(oldest)
    }
  }
  private fun resolveWebSession(input: JSONObject): WebSession {
    val sessionId = input.nullableString("sessionId") ?: throw BridgeFailure("invalidArgument", "Missing sessionId")
    val sessionUrl = input.nullableString("sessionUrl") ?: throw BridgeFailure("invalidArgument", "Missing sessionUrl")
    if (!input.has("expiresAtMs") || input.isNull("expiresAtMs")) throw BridgeFailure("invalidArgument", "Missing expiresAtMs")
    val expiresAtMs = input.getLong("expiresAtMs")
    val precreatedStripeSessionId = input.nullableString("precreatedStripeSessionId")
    val cached = cachedWebSessions[sessionId]
    if (cached != null &&
      cached.sessionUrl == sessionUrl &&
      cached.expiresAtMillis == expiresAtMs &&
      cached.precreatedStripeSessionId == precreatedStripeSessionId
    ) {
      return cached
    }
    throw WebFunnelException(
      code = "web_session_identity_mismatch",
      message = "Web session is no longer active or belongs to a different account; prepare a fresh session.",
      isRetryable = false,
    )
  }
  override fun hasFeature(session: String, featureId: String, options: String, promise: Promise) = run(promise, session) {
    val input = JSONObject(options)
    val requiredBalance = if (input.has("requiredBalance") && !input.isNull("requiredBalance")) input.getInt("requiredBalance") else 1
    val refresh = input.optBoolean("refresh", false)
    val result = Nuxie.hasFeature(featureId, requiredBalance, refresh)
    JSONObject(result.toWire()).toString()
  }
  override fun spendFeature(session: String, featureId: String, options: String, promise: Promise) = run(promise, session) {
    val input = JSONObject(options)
    val amount = if (input.has("amount") && !input.isNull("amount")) input.getInt("amount") else 1
    val operation = input.nullableString("operation")
    val result = Nuxie.spendFeature(featureId, amount, operation)
    JSONObject(mapOf(
      "featureId" to result.featureId,
      "operation" to result.operation,
      "amount" to result.amount,
      "spent" to result.spent,
      "reason" to result.reason,
      "balance" to result.balance,
      "unlimited" to result.unlimited,
    )).toString()
  }
  override fun refreshFeatures(session: String, promise: Promise) = run(promise, session) {
    val result = Nuxie.refreshFeatures()
    JSONObject(result.mapValues { it.value.toWire() }).toString()
  }
  override fun restorePurchases(session: String, promise: Promise) = run(promise, session) {
    JSONObject(when(Nuxie.restorePurchases()) {
      RestoreResult.Restored -> mapOf("type" to "restored")
      RestoreResult.NoPurchases -> mapOf("type" to "noPurchases")
      is RestoreResult.Failed -> mapOf("type" to "failed", "message" to "Restore failed")
    }).toString()
  }
  override fun completePurchase(session: String, requestId: String, result: String, promise: Promise) = run(promise, session) { purchases.completePurchase(requestId, JSONObject(result).toMap()); null }
  override fun completeRestore(session: String, requestId: String, result: String, promise: Promise) = run(promise, session) { purchases.completeRestore(requestId, JSONObject(result).toMap()); null }

  override fun nuxPreload(sourceJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.preload(context, sourceJson); null
  }
  override fun nuxPresent(startPayloadJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.present(context.currentActivity, startPayloadJson, standaloneEmitterToken); null
  }
  override fun nuxRegisterInlineSession(sessionId: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.registerInlineSession(sessionId, standaloneEmitterToken); null
  }
  override fun nuxUpdateResources(sessionId: String, resourcesJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.updateResources(sessionId, resourcesJson); null
  }
  override fun nuxSetColorScheme(sessionId: String, colorScheme: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.setColorScheme(sessionId, colorScheme); null
  }
  override fun nuxUpdateHandlers(sessionId: String, handlersJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.updateHandlers(sessionId, handlersJson); null
  }
  override fun nuxDismiss(sessionId: String, reason: String?, promise: Promise) = run(promise) {
    NuxStandaloneBridge.dismiss(sessionId, reason); null
  }
  override fun nuxDisposeView(sessionId: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.disposeView(sessionId); null
  }
  override fun nuxHandleBackPress(sessionId: String): Boolean =
    NuxStandaloneBridge.handleBackPress(sessionId)
  override fun completeNuxExternCall(requestId: String, resultJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.completeExternCall(requestId, resultJson); null
  }
  override fun completeNuxStoreProduct(requestId: String, responseJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.completeStoreProduct(requestId, responseJson); null
  }
  override fun completeNuxStoreHas(requestId: String, responseJson: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.completeStoreHas(requestId, responseJson); null
  }
  override fun completeNuxStoreStatus(requestId: String, status: String, promise: Promise) = run(promise) {
    NuxStandaloneBridge.completeStoreStatus(requestId, status); null
  }
}
private class BridgeFailure(val code: String, message: String) : IllegalStateException(message)
private fun FeatureAccess.toWire(): Map<String, Any?> = mapOf(
  "featureId" to featureId,
  "allowed" to allowed,
  "isMetered" to isMetered,
  "unlimited" to unlimited,
  "balance" to balance,
  "endsAtMs" to endsAtMillis,
  "staleAtMs" to staleAtMillis,
)
private fun FeatureInfo.Snapshot.toWire(): Map<String, Any?> = mapOf("identityGeneration" to identityGeneration.toString(), "revision" to revision.toString(),
  "state" to when(state) { FeatureInfo.State.Unknown -> "unknown"; FeatureInfo.State.Ready -> "ready"; FeatureInfo.State.Reconciling -> "reconciling" },
  "all" to all.mapValues { it.value.toWire() })
private fun JSONObject.nullableString(key: String): String? = if (!has(key) || isNull(key)) null else getString(key)
private fun JSONObject.toMap(): Map<String, Any?> = keys().asSequence().associateWith { key -> jsonValue(get(key)) }
private fun jsonValue(value: Any?): Any? = when(value) {
  JSONObject.NULL -> null
  is JSONObject -> value.toMap()
  is JSONArray -> (0 until value.length()).map { jsonValue(value.get(it)) }
  else -> value
}
private fun AppActionValue.toWire(): Any = when(this) {
  is AppActionValue.String -> value
  is AppActionValue.Int -> value
  is AppActionValue.Double -> value
  is AppActionValue.Bool -> value
}
private fun toJsonCompatible(value: Any?): Any = when (value) {
  null -> JSONObject.NULL
  is Map<*, *> -> JSONObject().apply {
    for ((k, v) in value) {
      if (k is String) put(k, toJsonCompatible(v))
    }
  }
  is Collection<*> -> JSONArray().apply {
    for (item in value) put(toJsonCompatible(item))
  }
  is Double -> if (value.isFinite()) value else 0.0
  is Float -> if (value.isFinite()) value.toDouble() else 0.0
  else -> value
}
private fun PreviewSession.toWire(): Map<String, Any?> = mapOf(
  "sessionId" to sessionId,
  "targetKind" to if (isDraftPreview) "draft" else "production",
  "draftId" to draftId,
  "draftName" to draftName,
  "draftSlug" to draftSlug,
  "targetReleaseId" to targetReleaseId,
  "pinMode" to pinMode.wireValue,
  "buildId" to buildId,
  "stateGeneration" to stateGeneration,
  "clockOffsetSecs" to clockOffsetSecs,
  "expiresAtMs" to expiresAtMillis,
  "initialExperienceId" to initialExperienceId,
  "lastPushedExperienceId" to lastPushedExperienceId,
  "pushSeq" to pushSeq,
  "deviceName" to deviceName,
  "namespace" to namespace,
)
private fun PreviewSessionState.runtimeTransitionKey(): String = when (this) {
  is PreviewSessionState.Inactive -> "inactive"
  is PreviewSessionState.Active -> "active:${session.sessionId}:${session.stateGeneration}"
  is PreviewSessionState.Ended -> "ended:${rawReason?.takeIf { it.isNotBlank() } ?: reason.wireValue}"
}
private fun PreviewSessionState.toWire(): Map<String, Any?> = when (this) {
  is PreviewSessionState.Inactive -> mapOf("status" to "inactive")
  is PreviewSessionState.Active -> mapOf(
    "status" to "active",
    "session" to session.toWire(),
  )
  is PreviewSessionState.Ended -> mapOf(
    "status" to "ended",
    "session" to session?.toWire(),
    "reason" to (rawReason?.takeIf { it.isNotBlank() } ?: reason.wireValue),
    "message" to reason.humanSummary,
  )
}
private fun NuxieDeepLinkResult.toWire(): Map<String, Any?> = when (this) {
  is NuxieDeepLinkResult.Preview -> mapOf(
    "kind" to "preview",
    "session" to session.toWire(),
  )
  is NuxieDeepLinkResult.WebClaim -> mapOf(
    "kind" to "webClaim",
    "webClaim" to result.toWire(),
  )
}
private fun PreviewSessionException.toWireCode(): String = when (this) {
  is PreviewSessionException.PreviewDisabledInBuild -> "previewDisabledInBuild"
  is PreviewSessionException.UserCancelled -> "previewUserCancelled"
  is PreviewSessionException.OverrideDisabled -> "previewOverrideDisabled"
  is PreviewSessionException.DraftBuildRequired -> "draftBuildRequired"
  is PreviewSessionException.Ended -> "previewSessionEnded"
  is PreviewSessionException.InvalidBootstrapToken -> "invalidBootstrapToken"
  is PreviewSessionException.NotActive -> "previewSessionNotActive"
  is PreviewSessionException.NetworkError -> "networkError"
}
private fun WebClaimRedemptionResult.toWire(): Map<String, Any?> = mapOf(
  "status" to status,
  "outcome" to outcome,
  "kind" to kind,
  "isWebSessionReturn" to isWebSessionReturn,
  "personId" to personId,
  "verifiedEmail" to verifiedEmail,
  "stripeCustomerId" to stripeCustomerId,
  "entitlements" to entitlements,
  "features" to features.mapValues { (_, access) ->
    mapOf(
      "active" to access.active,
      "unlimited" to access.unlimited,
      "balance" to access.balance,
      "endsAtMs" to access.endsAtMillis,
    )
  },
  "customerProperties" to toJsonCompatible(customerProperties),
  "webContext" to webContext?.let { ctx ->
    mapOf(
      "experienceId" to ctx.experienceId,
      "productId" to ctx.productId,
      "returnScreen" to ctx.returnScreen,
      "quizAnswers" to ctx.quizAnswers.mapValues { (_, v) -> v.toWire() },
      "attribution" to ctx.attribution,
      "values" to ctx.values.mapValues { (_, v) -> v.toWire() },
    )
  },
  "authoredExperienceId" to authoredExperienceId,
  "returnRoute" to returnRoute,
  "returnParams" to returnParams,
  "returnMode" to returnMode?.wireValue,
  "persistedState" to persistedState?.let(::toJsonCompatible),
  "sessionId" to sessionId,
  "cancelled" to cancelled,
)
private fun WebFunnelException.toWire(): Map<String, Any?> = mapOf(
  "code" to code,
  "message" to message,
  "statusCode" to statusCode,
  "manageUrl" to manageUrl,
  "retryAfterMs" to retryAfterMillis,
  "isRetryable" to isRetryable,
)
private fun WebSession.toWire(): Map<String, Any?> = mapOf(
  "sessionId" to sessionId,
  "sessionUrl" to sessionUrl,
  "expiresAtMs" to expiresAtMillis,
  "precreatedStripeSessionId" to precreatedStripeSessionId,
)
private fun WebSessionStatus.toWire(): Map<String, Any?> = mapOf(
  "sessionId" to sessionId,
  "status" to status.wireValue,
  "authoredExperienceId" to authoredExperienceId,
  "targetRoute" to targetRoute,
  "returnRoute" to returnRoute,
  "returnParams" to returnParams,
  "returnMode" to returnMode?.wireValue,
  "persistedState" to persistedState?.let(::toJsonCompatible),
  "claimToken" to claimToken,
  "completedAtMs" to completedAtMillis,
  "expiresAtMs" to expiresAtMillis,
)
private fun parseWebSessionRequest(input: JSONObject): WebSessionRequest {
  val targetParams = input.optJSONObject("targetParams")?.let { obj ->
    val params = LinkedHashMap<String, String>()
    val keys = obj.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      val raw = obj.get(key)
      if (raw !is String) throw BridgeFailure("invalidArgument", "targetParams.$key must be a string")
      params[key] = raw
    }
    params
  }
  val persistedState = input.optJSONObject("persistedState")?.toMap()
  return WebSessionRequest(
    authoredExperienceId = input.nullableString("authoredExperienceId"),
    experienceId = input.nullableString("experienceId"),
    experienceVersionId = input.nullableString("experienceVersionId"),
    targetRoute = input.nullableString("targetRoute"),
    targetParams = targetParams,
    targetQuery = input.nullableString("targetQuery"),
    persistedState = persistedState,
    productId = input.nullableString("productId"),
    locale = input.nullableString("locale"),
    customerEmail = input.nullableString("customerEmail"),
  )
}
