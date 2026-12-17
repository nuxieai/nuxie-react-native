package ai.nuxie.reactnative

import ai.nuxie.sdk.*
import ai.nuxie.sdk.billing.PurchaseHandlingMode
import ai.nuxie.sdk.billing.RestoreResult
import ai.nuxie.sdk.features.FeatureAccess
import ai.nuxie.sdk.features.FeatureInfo
import ai.nuxie.sdk.webfunnel.WebBreakoutRequest
import ai.nuxie.sdk.webfunnel.WebBreakoutSession
import ai.nuxie.sdk.webfunnel.WebClaimRedemptionResult
import ai.nuxie.sdk.webfunnel.WebFunnelException
import android.app.Activity
import android.content.Intent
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
    private const val BRIDGE_CONTRACT = 3
    private var owner = WeakReference<NuxieModule>(null)
    private var configurationKey: String? = null
  }
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var session: String? = null
  private var standaloneEmitterToken: String? = null
  private var snapshotJob: Job? = null
  private var handledIntentKey: String? = null
  @Volatile private var hostResumed: Boolean = false
  @Volatile private var latestIntent: Pair<WeakReference<Activity>, Intent>? = null
  private val activityEventListener = object : BaseActivityEventListener() {
    override fun onNewIntent(intent: Intent) {
      val current = context.currentActivity
      latestIntent = if (current != null) WeakReference(current) to intent else null
    }
  }
  private val cachedBreakoutSessions = LinkedHashMap<String, WebBreakoutSession>()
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
  override fun onHostResume() { hostResumed = true }
  override fun onHostPause() { hostResumed = false }
  override fun onHostDestroy() {
    hostResumed = false
    latestIntent = null
  }
  override fun invalidate() {
    hostResumed = false
    context.removeLifecycleEventListener(this)
    context.removeActivityEventListener(activityEventListener)
    latestIntent = null
    standaloneEmitterToken?.let { NuxStandaloneBridge.unregisterEmitter(it) }
    standaloneEmitterToken = null
    scope.launch {
      snapshotJob?.cancel(); purchases.cancelPending("runtime_invalidated")
      cachedBreakoutSessions.clear(); handledIntentKey = null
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
    purchases.cancelPending("session_replaced"); snapshotJob?.cancel(); cachedBreakoutSessions.clear(); handledIntentKey = null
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
        webCheckoutRouting = if (input.optString("webCheckoutRouting") == "prefer_web_breakout") {
          WebCheckoutRouting.PREFER_WEB_BREAKOUT
        } else {
          WebCheckoutRouting.EXPERIENCE_CONTROLLED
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
      configurationKey = key
      snapshotJob = scope.launch { Nuxie.features.snapshot.collect { send("features", it.toWire()) } }
      JSONObject(mapOf("session" to attached, "contract" to BRIDGE_CONTRACT, "nativeVersion" to Nuxie.version,
        "isIdentified" to Nuxie.isIdentified, "distinctId" to Nuxie.distinctId,
        "snapshot" to Nuxie.features.snapshot.value.toWire())).toString()
    } catch (error: Exception) {
      if (!Nuxie.isSetup) { owner.clear(); session = null; if (Nuxie.listener === listener) Nuxie.listener = null }
      throw error
    }
  }
  override fun shutdown(session: String, promise: Promise) = run(promise, session) {
    snapshotJob?.cancel(); purchases.cancelPending("shutdown"); cachedBreakoutSessions.clear(); handledIntentKey = null
    Nuxie.shutdownAndAwait()
    if (Nuxie.listener === listener) Nuxie.listener = null
    this.session = null; owner.clear(); configurationKey = null; null
  }
  override fun identify(session: String, customerId: String, properties: String, promise: Promise) = run(promise, session) {
    val normalizedId = customerId.trim()
    if (!Nuxie.isIdentified || Nuxie.distinctId != normalizedId) {
      cachedBreakoutSessions.clear()
    }
    val options = JSONObject(properties)
    Nuxie.identify(customerId, options.optJSONObject("properties")?.toMap(), options.optJSONObject("propertiesSetOnce")?.toMap()); null
  }
  override fun reset(session: String, promise: Promise) = run(promise, session) { cachedBreakoutSessions.clear(); Nuxie.reset(); null }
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
  override fun handleDeepLink(session: String, url: String, options: String, promise: Promise) = run(promise, session) {
    val param = JSONObject(options).nullableString("claimQueryParameter")
    val result = Nuxie.handleDeepLink(url, param)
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
    val result = Nuxie.handleIntent(intent, param)
    if (result != null && intentKey != null) {
      handledIntentKey = intentKey
    }
    JSONObject(mapOf("result" to result?.toWire())).toString()
  }
  override fun redeemWebClaim(session: String, token: String, promise: Promise) = run(promise, session) {
    JSONObject(Nuxie.redeemWebClaim(token).toWire()).toString()
  }
  override fun prepareWebBreakout(session: String, request: String, promise: Promise) = run(promise, session) {
    val prepared = Nuxie.prepareWebBreakout(parseBreakoutRequest(JSONObject(request)))
    cacheBreakoutSession(prepared)
    JSONObject(prepared.toWire()).toString()
  }
  override fun openWebBreakout(session: String, breakoutSession: String, promise: Promise) = run(promise, session) {
    val activity = requireResumedActivity()
    val resolved = resolveBreakoutSession(JSONObject(breakoutSession))
    Nuxie.openWebBreakout(activity, resolved)
    null
  }
  override fun startWebBreakout(session: String, request: String, promise: Promise) = run(promise, session) {
    val activity = requireResumedActivity()
    val started = Nuxie.startWebBreakout(activity, parseBreakoutRequest(JSONObject(request)))
    cacheBreakoutSession(started)
    JSONObject(started.toWire()).toString()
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
      throw BridgeFailure("missingActivity", "A resumed foreground Activity is required to open Breakout checkout")
    }
    return activity
  }
  private fun cacheBreakoutSession(session: WebBreakoutSession) {
    cachedBreakoutSessions.remove(session.breakoutId)
    cachedBreakoutSessions[session.breakoutId] = session
    while (cachedBreakoutSessions.size > 64) {
      val oldest = cachedBreakoutSessions.keys.firstOrNull() ?: break
      cachedBreakoutSessions.remove(oldest)
    }
  }
  private fun resolveBreakoutSession(input: JSONObject): WebBreakoutSession {
    val breakoutId = input.nullableString("breakoutId") ?: throw BridgeFailure("invalidArgument", "Missing breakoutId")
    val entryUrl = input.nullableString("entryUrl") ?: throw BridgeFailure("invalidArgument", "Missing entryUrl")
    if (!input.has("expiresAtMs") || input.isNull("expiresAtMs")) throw BridgeFailure("invalidArgument", "Missing expiresAtMs")
    val expiresAtMs = input.getLong("expiresAtMs")
    val cached = cachedBreakoutSessions[breakoutId]
    if (cached != null && cached.entryUrl == entryUrl && cached.expiresAtMillis == expiresAtMs) {
      return cached
    }
    throw WebFunnelException(
      code = "breakout_identity_mismatch",
      message = "Breakout checkout session is no longer active or belongs to a different account; prepare a fresh session.",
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
private fun WebClaimRedemptionResult.toWire(): Map<String, Any?> = mapOf(
  "status" to status,
  "outcome" to outcome,
  "kind" to kind,
  "isBreakoutReturn" to isBreakoutReturn,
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
  "breakoutId" to breakoutId,
)
private fun WebBreakoutSession.toWire(): Map<String, Any?> = mapOf(
  "breakoutId" to breakoutId,
  "entryUrl" to entryUrl,
  "expiresAtMs" to expiresAtMillis,
)
private fun parseBreakoutRequest(input: JSONObject): WebBreakoutRequest {
  val experienceId = input.nullableString("experienceId")?.trim()
  val productId = input.nullableString("productId")?.trim()
  if (experienceId.isNullOrEmpty() || productId.isNullOrEmpty()) {
    throw BridgeFailure("invalidArgument", "experienceId and productId are required")
  }
  val state = LinkedHashMap<String, AppActionValue>()
  input.optJSONObject("screenState")?.let { obj ->
    val keys = obj.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      val item = obj.get(key)
      state[key] = when (item) {
        is String -> AppActionValue.String(item)
        is Boolean -> AppActionValue.Bool(item)
        is Int -> AppActionValue.Int(item.toLong())
        is Long -> AppActionValue.Int(item)
        is Number -> {
          val dbl = item.toDouble()
          if (!dbl.isFinite()) throw BridgeFailure("invalidArgument", "screenState.$key must be finite")
          if (dbl % 1.0 == 0.0 && dbl >= -9007199254740991.0 && dbl <= 9007199254740991.0) AppActionValue.Int(dbl.toLong()) else AppActionValue.Double(dbl)
        }
        else -> throw BridgeFailure("invalidArgument", "screenState.$key must be a scalar value")
      }
    }
  }
  return WebBreakoutRequest(
    experienceId = experienceId,
    productId = productId,
    variantId = input.nullableString("variantId"),
    locale = input.nullableString("locale"),
    screenState = state,
    customerEmail = input.nullableString("customerEmail"),
  )
}
