import { spawn } from "node:child_process";
import { win32 } from "node:path";

const mac = `
ObjC.import('AppKit');
function run(args) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(args[0]));
  if (!app || ObjC.unwrap(app.bundleIdentifier) !== 'com.deepseek.dsh') throw Error('wrong-app');
  const url = app.bundleURL;
  if (!url || !url.isFileURL || app.terminated) throw Error('not-running');
  const io = $.NSFileHandle;
  io.fileHandleWithStandardOutput.writeData($('ready\\n').dataUsingEncoding($.NSUTF8StringEncoding));
  const command = $.NSString.alloc.initWithDataEncoding(io.fileHandleWithStandardInput.availableData, $.NSUTF8StringEncoding);
  if (ObjC.unwrap(command) !== 'go' || app.terminated || !app.terminate) return;
  for (let attempt = 0; attempt < 240; attempt++) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));
    if (app.terminated) {
      for (let retry = 0; retry < 3; retry++) {
        if ($.NSWorkspace.sharedWorkspace.openURL(url)) return;
        $.NSThread.sleepForTimeInterval(1);
      }
      throw Error('launch-failed');
    }
  }
  throw Error('quit-timeout');
}`;

const windows = `
$ErrorActionPreference = 'Stop'
Remove-Item Env:ELECTRON_RUN_AS_NODE,Env:DSH_DESKTOP_NODE_EXECUTABLE,Env:NODE_OPTIONS,Env:NODE_CHANNEL_FD -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$app = Get-Process -Id $desktopId
$path = $app.Path
if (!$path -or $app.SessionId -ne (Get-Process -Id $PID).SessionId -or $app.Product -ne 'DeepSeek Harness' -or $app.HasExited) { throw 'wrong-app' }
$folder = Split-Path -LiteralPath $path
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$owned = New-Object System.Windows.Automation.PropertyCondition($element::ProcessIdProperty, [int]$app.Id)
function Find-Action($names, $roles, $expand) {
  foreach ($window in $element::RootElement.FindAll($scope::Children, $owned)) {
    foreach ($role in $roles) {
      $condition = New-Object System.Windows.Automation.PropertyCondition($element::ControlTypeProperty, $role)
      foreach ($item in $window.FindAll($scope::Descendants, $condition)) {
        if ($item.Current.ProcessId -eq $app.Id -and $item.Current.IsEnabled -and $names -contains ($item.Current.Name.Split([char]9)[0].Replace('&',''))) {
          $pattern = $null
          if ($expand -and $item.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { return $pattern }
          if ($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { return $pattern }
        }
      }
    }
  }
}
$control = [System.Windows.Automation.ControlType]
if ($app.MainWindowHandle -eq 0) {
  Start-Process -FilePath $path -WorkingDirectory $folder
  Start-Sleep -Milliseconds 1200
}
for ($attempt = 0; $attempt -lt 12; $attempt++) {
  $menu = Find-Action @('Application','应用','アプリケーション','Solicitud','Anwendung','Приложение','Aplicativo') @($control::MenuItem) $true
  if ($menu -or $app.HasExited) { break }
  Start-Sleep -Milliseconds 250
}
if (!$menu -or $app.HasExited) { throw 'menu-unavailable' }
if ($menu -is [System.Windows.Automation.ExpandCollapsePattern]) { $menu.Expand() } else { $menu.Invoke() }
for ($attempt = 0; $attempt -lt 12; $attempt++) {
  Start-Sleep -Milliseconds 150
  $quit = Find-Action @('Exit','退出','終了','Salir','Quitter','Beenden','Выход','Sair') @($control::MenuItem)
  if ($quit -or $app.HasExited) { break }
}
if (!$quit -or $app.HasExited) { throw 'quit-unavailable' }
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'go' -or $app.HasExited) { exit 1 }
try { $quit.Invoke() } catch [System.Windows.Automation.ElementNotAvailableException] {}
if (!$app.WaitForExit(60000)) { throw 'quit-timeout' }
for ($attempt = 0; $attempt -lt 3; $attempt++) {
  try {
    if ((Get-Item -LiteralPath $path).VersionInfo.ProductName -ne 'DeepSeek Harness') { throw 'wrong-app' }
    $started = Start-Process -FilePath $path -WorkingDirectory $folder -PassThru
    if (!$started.WaitForExit(2000)) { exit 0 }
    if (Get-Process -Name $app.ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $path -and $_.SessionId -eq $app.SessionId }) { exit 0 }
  } catch { if ($attempt -eq 2) { throw } }
  Start-Sleep -Milliseconds 1000
}
throw 'launch-failed'
`;

export function restartPlan(platform, parent, env = process.env) {
	if (!Number.isSafeInteger(parent) || parent <= 1) return null;
	if (platform === "darwin") return ["/usr/bin/osascript", ["-l", "JavaScript", "-e", mac, String(parent)]];
	if (platform !== "win32" || !env.SystemRoot || !win32.isAbsolute(env.SystemRoot)) return null;
	const exe = win32.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const script = Buffer.from(`$desktopId = ${parent}\n${windows}`, "utf16le").toString("base64");
	return [exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", script]];
}

export function restartDesktop(plan, authorize, launch = spawn) {
	return new Promise((resolve) => {
		const child = launch(...plan, { cwd: plan[0] === "/usr/bin/osascript" ? "/" : win32.dirname(plan[0]), detached: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
		let active = true;
		const stop = () => {
			if (!active) return;
			active = false;
			clearTimeout(timer);
			child.stdin.destroy();
			child.stdout.destroy();
			child.unref();
			resolve(false);
		};
		const timer = setTimeout(stop, 80000);
		child.once("error", stop);
		child.once("exit", stop);
		child.stdin.on("error", stop);
		child.stdout.on("error", stop);
		child.stdout.setEncoding("utf8");
		let line = "";
		child.stdout.on("data", async (chunk) => {
			line += chunk;
			if (!line.includes("\n")) return;
			child.stdout.removeAllListeners("data");
			try {
				if (line.trim() !== "ready" || !await authorize() || !active) return stop();
				child.stdin.end(plan[0] === "/usr/bin/osascript" ? "go" : "go\n");
				child.stdout.unref?.();
				child.unref();
				timer.unref?.();
			} catch { stop(); }
		});
	});
}
