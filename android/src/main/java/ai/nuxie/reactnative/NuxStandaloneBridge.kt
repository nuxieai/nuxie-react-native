package ai.nuxie.reactnative

import ai.nuxie.nux.NuxSurfaceView
import ai.nuxie.nux.bridge.NuxBridgeEvent
import ai.nuxie.nux.bridge.NuxBridgeWire
import ai.nuxie.nux.bridge.NuxStandaloneBridgeCore
import android.app.Activity
import android.content.Context
import android.view.ViewGroup
import com.facebook.react.bridge.ReactApplicationContext
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONObject

internal typealias NuxBridgeFailure = ai.nuxie.nux.bridge.NuxBridgeFailure

/**
 * Thin React Native adapter over [NuxStandaloneBridgeCore], shared by
 * [NuxieModule] (TurboModule RPCs) and [NuxViewManager] (Fabric inline `<NuxView>`).
 */
internal object NuxStandaloneBridge {
  private class RegisteredEmitter(
    val active: AtomicBoolean,
    val emit: (String) -> Unit,
  )

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val emitters = ConcurrentHashMap<String, RegisteredEmitter>()
  private val hasPresentActivityOverride = ThreadLocal<Boolean>()
  private val presentActivityOverride = ThreadLocal<Activity?>()

  @Volatile
  private var appContext: Context? = null

  @Volatile
  private var reactContextRef: WeakReference<ReactApplicationContext>? = null

  private val core = NuxStandaloneBridgeCore(
    contextProvider = {
      appContext
        ?: reactContextRef?.get()?.let { it.applicationContext ?: it }
        ?: throw NuxBridgeFailure("noContext", "No Android Context is available for standalone Nux.")
    },
    activityProvider = {
      if (hasPresentActivityOverride.get() == true) {
        presentActivityOverride.get()
      } else {
        reactContextRef?.get()?.currentActivity
      }
    },
  )

  fun registerEmitter(context: Context, emitter: (String) -> Unit): String {
    appContext = context.applicationContext ?: context
    if (context is ReactApplicationContext) {
      reactContextRef = WeakReference(context)
    }
    val active = AtomicBoolean(true)
    val token = core.registerEmitter { event ->
      if (!active.get()) return@registerEmitter false
      val json = event.toEnvelopeJson()
      scope.launch {
        if (active.get()) {
          runCatching { emitter(json) }
        }
      }
      true
    }
    emitters[token] = RegisteredEmitter(active, emitter)
    return token
  }

  fun unregisterEmitter(token: String) {
    emitters.remove(token)?.active?.set(false)
    core.unregisterEmitter(token)
  }

  fun updateHostActivity(activity: Activity?) {
    if (activity != null) {
      appContext = activity.applicationContext ?: activity
    }
    core.updateHostActivity(activity)
  }

  suspend fun preload(context: Context, sourceJson: String) {
    appContext = context.applicationContext ?: context
    core.preload(sourceJson)
  }

  fun present(activity: Activity?, startPayloadJson: String, emitterToken: String? = null) {
    if (activity != null) {
      appContext = activity.applicationContext ?: activity
    }
    hasPresentActivityOverride.set(true)
    presentActivityOverride.set(activity)
    try {
      core.present(startPayloadJson, emitterToken)
    } finally {
      hasPresentActivityOverride.remove()
      presentActivityOverride.remove()
    }
  }

  fun registerInlineSession(sessionId: String, emitterToken: String?) {
    core.registerInlineSession(sessionId, emitterToken)
  }

  fun mountInlineView(container: ViewGroup, startPayloadJson: String?): String? {
    core.unmountInlineView(container)
    if (startPayloadJson.isNullOrEmpty()) return null
    if (appContext == null) {
      appContext = container.context.applicationContext ?: container.context
    }
    return try {
      core.mountInlineView(payloadJson = startPayloadJson, container = container)
    } catch (error: Throwable) {
      emitMountFailureOutcome(startPayloadJson, error)
      null
    }
  }

  fun unmountInlineView(container: ViewGroup) {
    core.unmountInlineView(container)
  }

  fun inlineSurfaceView(sessionId: String): NuxSurfaceView? = core.inlineSurfaceView(sessionId)

  fun handleBackPress(sessionId: String): Boolean = core.handleBackPress(sessionId)

  fun updateResources(sessionId: String, resourcesJson: String) {
    core.updateResources(sessionId, resourcesJson)
  }

  fun setColorScheme(sessionId: String, colorScheme: String) {
    core.setColorScheme(sessionId, colorScheme)
  }

  fun updateHandlers(sessionId: String, handlersJson: String) {
    core.updateHandlers(sessionId, handlersJson)
  }

  suspend fun dismiss(sessionId: String, reason: String?) {
    core.dismiss(sessionId, reason)
  }

  fun disposeView(sessionId: String) {
    core.disposeView(sessionId)
  }

  fun completeExternCall(requestId: String, resultJson: String) {
    core.completeExternCall(requestId, resultJson)
  }

  fun completeStoreProduct(requestId: String, responseJson: String) {
    core.completeStoreProduct(requestId, responseJson)
  }

  fun completeStoreHas(requestId: String, responseJson: String) {
    core.completeStoreHas(requestId, responseJson)
  }

  fun completeStoreStatus(requestId: String, status: String) {
    core.completeStoreStatus(requestId, status)
  }

  fun errorCodeAndMessage(error: Throwable): Pair<String, String> =
    NuxBridgeWire.errorCodeAndMessage(error)

  private fun emitMountFailureOutcome(payloadJson: String, error: Throwable) {
    val sessionId = NuxBridgeWire.extractSessionId(payloadJson) ?: return
    val (code, message) = NuxBridgeWire.errorCodeAndMessage(error)
    val envelope = JSONObject()
      .put("standalone", true)
      .put("name", NuxBridgeEvent.EVENT_OUTCOME)
      .put(
        "payload",
        JSONObject()
          .put("sessionId", sessionId)
          .put("kind", "failed")
          .put("errorCode", code)
          .put("errorMessage", message),
      )
      .toString()
    scope.launch {
      for (entry in emitters.values) {
        if (entry.active.get()) {
          runCatching { entry.emit(envelope) }
        }
      }
    }
  }
}
