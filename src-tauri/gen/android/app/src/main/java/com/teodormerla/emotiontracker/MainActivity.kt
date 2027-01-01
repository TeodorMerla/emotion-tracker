package com.teodormerla.emotiontracker

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.Bundle
import android.os.ParcelUuid
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : TauriActivity() {
  private var multicastLock: WifiManager.MulticastLock? = null
  private var bleAdvertiser: BluetoothLeAdvertiser? = null
  private val serviceUuid = ParcelUuid.fromString("0000e701-0000-1000-8000-00805f9b34fb")
  private val permReqCode = 1001

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    multicastLock = wifi.createMulticastLock("emotiontracker_mdns").apply {
      setReferenceCounted(false)
      acquire()
    }

    requestRequiredPermissions()
  }

  private fun requestRequiredPermissions() {
    val needed = mutableListOf<String>()
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      needed.add(Manifest.permission.CAMERA)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      listOf(
        Manifest.permission.BLUETOOTH_SCAN,
        Manifest.permission.BLUETOOTH_ADVERTISE,
        Manifest.permission.BLUETOOTH_CONNECT
      ).forEach { perm ->
        if (ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED) {
          needed.add(perm)
        }
      }
    }
    if (needed.isNotEmpty()) {
      ActivityCompat.requestPermissions(this, needed.toTypedArray(), permReqCode)
    } else {
      startBleAdvertising("emotion-tracker")
    }
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == permReqCode) {
      startBleAdvertising("emotion-tracker")
    }
  }

  @SuppressLint("MissingPermission")
  private fun startBleAdvertising(payload: String) {
    val btManager = getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager ?: return
    val adapter = btManager.adapter ?: return
    if (!adapter.isEnabled) return

    bleAdvertiser = adapter.bluetoothLeAdvertiser ?: return
    val settings = AdvertiseSettings.Builder()
      .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)
      .setConnectable(false)
      .setTimeout(0)
      .build()

    val data = AdvertiseData.Builder()
      .setIncludeDeviceName(false)
      .addServiceUuid(serviceUuid)
      .addServiceData(serviceUuid, payload.toByteArray(Charsets.UTF_8))
      .build()

    bleAdvertiser?.startAdvertising(settings, data, object : AdvertiseCallback() {})
  }

  override fun onDestroy() {
    multicastLock?.release()
    super.onDestroy()
  }

  private class DataSaverBridge(private val activity: MainActivity) {
    @JavascriptInterface
    fun isRestricted(): Boolean {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
      val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
      return cm.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
    }

    @JavascriptInterface
    fun isLocalNetworkGranted(): Boolean {
      return ContextCompat.checkSelfPermission(
        activity,
        "android.permission.ACCESS_LOCAL_NETWORK"
      ) == PackageManager.PERMISSION_GRANTED
    }

    @JavascriptInterface
    fun requestLocalNetwork() {
      activity.runOnUiThread {
        ActivityCompat.requestPermissions(
          activity,
          arrayOf("android.permission.ACCESS_LOCAL_NETWORK"),
          1001
        )
      }
    }

    @JavascriptInterface
    fun openSettings() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
      val intent = Intent(
        Settings.ACTION_IGNORE_BACKGROUND_DATA_RESTRICTIONS_SETTINGS,
        Uri.parse("package:${activity.packageName}")
      )
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.runOnUiThread {
        activity.startActivity(intent)
      }
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    val bridge = DataSaverBridge(this)
    webView.addJavascriptInterface(bridge, "AndroidDataSaver")
    if (!bridge.isLocalNetworkGranted()) {
      bridge.requestLocalNetwork()
    }
  }
}
