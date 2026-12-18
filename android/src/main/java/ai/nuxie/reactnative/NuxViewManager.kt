package ai.nuxie.reactnative

import ai.nuxie.nux.NuxSurfaceView
import android.content.Context
import android.content.ContextWrapper
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.OnBackPressedDispatcherOwner
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.ViewManagerDelegate
import com.facebook.react.viewmanagers.NuxViewManagerDelegate
import com.facebook.react.viewmanagers.NuxViewManagerInterface

/**
 * Host container that:
 * 1. Re-measures and re-lays out asynchronously added native [NuxSurfaceView]
 *    children inside React Native's `ReactViewGroup` (whose `requestLayout()`
 *    is a no-op outside Yoga commits).
 * 2. Forwards Android Back presses to the active inline session via
 *    [NuxStandaloneBridge.handleBackPress] while attached and visible, falling
 *    through to React Native / Activity back handling whenever Nux does not
 *    consume the event.
 */
class NuxSurfaceHostView(context: Context) : FrameLayout(context) {
  internal var activeSessionId: String? = null
  val surfaceView: NuxSurfaceView?
    get() = activeSessionId?.let(NuxStandaloneBridge::inlineSurfaceView)

  private var layoutScheduled = false
  private var backCallback: OnBackPressedCallback? = null

  private val measureAndLayout = Runnable {
    layoutScheduled = false
    if (width <= 0 || height <= 0) return@Runnable
    measure(
      MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY),
    )
    layout(left, top, right, bottom)
  }

  override fun requestLayout() {
    super.requestLayout()
    if (!layoutScheduled && isAttachedToWindow && width > 0 && height > 0) {
      layoutScheduled = true
      post(measureAndLayout)
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    registerBackCallback()
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(measureAndLayout)
    layoutScheduled = false
    unregisterBackCallback()
    super.onDetachedFromWindow()
  }

  internal fun cleanup() {
    removeCallbacks(measureAndLayout)
    layoutScheduled = false
    unregisterBackCallback()
  }

  private fun registerBackCallback() {
    if (backCallback != null) return
    val dispatcher = findBackDispatcherOwner(context)?.onBackPressedDispatcher ?: return
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val sessionId = activeSessionId
        if (isAttachedToWindow && isShown && sessionId != null && NuxStandaloneBridge.handleBackPress(sessionId)) {
          return
        }
        isEnabled = false
        try {
          dispatcher.onBackPressed()
        } finally {
          if (isAttachedToWindow && backCallback === this) {
            isEnabled = true
          }
        }
      }
    }
    dispatcher.addCallback(callback)
    backCallback = callback
  }

  private fun unregisterBackCallback() {
    backCallback?.remove()
    backCallback = null
  }

  private companion object {
    fun findBackDispatcherOwner(context: Context?): OnBackPressedDispatcherOwner? {
      var current = context
      while (current != null) {
        if (current is OnBackPressedDispatcherOwner) return current
        current = if (current is ContextWrapper) current.baseContext else null
      }
      return null
    }
  }
}

@ReactModule(name = NuxViewManager.REACT_CLASS)
class NuxViewManager : SimpleViewManager<NuxSurfaceHostView>(), NuxViewManagerInterface<NuxSurfaceHostView> {
  private val delegate: ViewManagerDelegate<NuxSurfaceHostView> = NuxViewManagerDelegate(this)

  override fun getName(): String = REACT_CLASS

  override fun getDelegate(): ViewManagerDelegate<NuxSurfaceHostView> = delegate

  override fun createViewInstance(context: ThemedReactContext): NuxSurfaceHostView =
    NuxSurfaceHostView(context.currentActivity ?: context)

  override fun setStartPayloadJson(view: NuxSurfaceHostView, value: String?) {
    view.activeSessionId = NuxStandaloneBridge.mountInlineView(view, value)
    view.requestLayout()
  }

  override fun onDropViewInstance(view: NuxSurfaceHostView) {
    view.cleanup()
    view.activeSessionId = null
    NuxStandaloneBridge.unmountInlineView(view)
    super.onDropViewInstance(view)
  }

  companion object {
    const val REACT_CLASS = "NuxView"
  }
}
