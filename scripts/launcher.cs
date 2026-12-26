using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

namespace NasDropLauncher
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();

            string appDir = AppDomain.CurrentDomain.BaseDirectory;
            string serverScript = Path.Combine(appDir, "server.mjs");
            if (!File.Exists(serverScript))
            {
                MessageBox.Show(
                    "未找到 server.mjs，请确保将压缩包内所有文件完整解压到同一目录后再运行 NasDrop.exe。",
                    "NasDrop 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            int port = 19527;
            string portEnv = Environment.GetEnvironmentVariable("NASDROP_PORT");
            int parsedPort;
            if (!string.IsNullOrEmpty(portEnv) && int.TryParse(portEnv, out parsedPort) && parsedPort > 0 && parsedPort < 65536)
            {
                port = parsedPort;
            }

            bool noOpen = string.Equals(Environment.GetEnvironmentVariable("NASDROP_NO_OPEN"), "1", StringComparison.Ordinal);
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--no-open", StringComparison.OrdinalIgnoreCase))
                {
                    noOpen = true;
                }
            }

            string nodeError;
            if (!CheckNodeRuntime(out nodeError))
            {
                DialogResult choice = MessageBox.Show(
                    "NasDrop 需要本机安装 Node.js 22.5+（推荐 Node.js 26+，需支持内置 node:sqlite）。\n\n" +
                    "检测结果：" + nodeError + "\n\n" +
                    "是否立即打开 Node.js 官网下载页面？",
                    "NasDrop — 缺少运行环境",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (choice == DialogResult.Yes)
                {
                    OpenDefaultBrowser("https://nodejs.org/");
                }
                return 1;
            }

            if (!IsPortOpen("127.0.0.1", port, 150))
            {
                if (!StartBackendServer(appDir, serverScript, port))
                {
                    MessageBox.Show(
                        "无法启动 NasDrop 本地服务，请检查 Node.js 环境或尝试在命令行运行 node server.mjs 查看详情。",
                        "NasDrop 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return 1;
                }

                bool ready = false;
                for (int i = 0; i < 40; i++)
                {
                    if (IsPortOpen("127.0.0.1", port, 150))
                    {
                        ready = true;
                        break;
                    }
                    Thread.Sleep(150);
                }

                if (!ready)
                {
                    MessageBox.Show(
                        "NasDrop 后台服务启动超时（端口 " + port + " 未响应），请尝试在命令行运行 node server.mjs 排查原因。",
                        "NasDrop 启动超时",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    return 1;
                }
            }

            if (!noOpen)
            {
                OpenAppWindow(appDir, port);
            }

            return 0;
        }

        private static bool CheckNodeRuntime(out string errorDetail)
        {
            errorDetail = "";
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "-e \"require('node:sqlite'); console.log(process.version)\"",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                };
                using (Process p = Process.Start(psi))
                {
                    if (p == null)
                    {
                        errorDetail = "无法调用 node 命令";
                        return false;
                    }
                    string stderr = p.StandardError.ReadToEnd().Trim();
                    p.WaitForExit(5000);
                    if (p.ExitCode == 0)
                    {
                        return true;
                    }
                    errorDetail = string.IsNullOrEmpty(stderr)
                        ? "当前 Node.js 版本过低，不支持内置 node:sqlite"
                        : "当前 Node.js 不支持内置 node:sqlite（请升级至 Node.js 22.5+ / 26+）";
                    return false;
                }
            }
            catch
            {
                errorDetail = "系统 PATH 中未找到 node 命令（尚未安装 Node.js）";
                return false;
            }
        }

        private static bool StartBackendServer(string appDir, string serverScript, int port)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    Arguments = "\"" + serverScript + "\"",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["NASDROP_PORT"] = port.ToString();
                Process p = Process.Start(psi);
                return p != null;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsPortOpen(string host, int port, int timeoutMs)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    IAsyncResult result = client.BeginConnect(host, port, null, null);
                    bool success = result.AsyncWaitHandle.WaitOne(timeoutMs);
                    if (!success) return false;
                    client.EndConnect(result);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void OpenAppWindow(string appDir, int port)
        {
            string url = "http://127.0.0.1:" + port;
            string edgeX86 = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                "Microsoft", "Edge", "Application", "msedge.exe"
            );
            string edgeX64 = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "Microsoft", "Edge", "Application", "msedge.exe"
            );

            string edgeExe = File.Exists(edgeX86) ? edgeX86 : (File.Exists(edgeX64) ? edgeX64 : null);
            if (edgeExe != null)
            {
                string dataDir = Environment.GetEnvironmentVariable("NASDROP_DATA_DIR");
                if (string.IsNullOrEmpty(dataDir))
                {
                    dataDir = Path.Combine(appDir, "data");
                }
                string profileDir = Path.Combine(dataDir, "edge-profile");
                Directory.CreateDirectory(profileDir);

                Process.Start(new ProcessStartInfo
                {
                    FileName = edgeExe,
                    Arguments = "--app=" + url + " --window-size=1280,820 --user-data-dir=\"" + profileDir + "\"",
                    UseShellExecute = false
                });
                return;
            }

            OpenDefaultBrowser(url);
        }

        private static void OpenDefaultBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch
            {
                // Ignore browser launch errors
            }
        }
    }
}
