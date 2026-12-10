Set Theme {"name": "omp-site","black": "#09070F","red": "#FF6B6B","green": "#5FD37F","yellow": "#ECBE24","blue": "#9362F4","magenta": "#F84FCC","cyan": "#00DBE4","white": "#C3C3CD","brightBlack": "#272432","brightRed": "#FF8C8C","brightGreen": "#7FE6A0","brightYellow": "#F4D255","brightBlue": "#B59CFF","brightMagenta": "#FA8CD7","brightCyan": "#7FE9EF","brightWhite": "#F7F5EF","background": "#100E18","foreground": "#F7F5EF","selection": "#5025394A","cursor": "#F84FCC"}

Hide
Type "cd /tmp/omp-native"
Enter
Sleep 200ms
Show

Type "omp"
Enter
Sleep 14s

Type "Use the debug tool to debug the native binary ./demo with argv [7]. Use lldb-dap. Set a breakpoint at the xorshift32 line that XORs with shift-left 13. Launch, wait for the breakpoint, then call debug variables to dump the locals, debug disassemble around the current frame to show machine code, and debug stack_trace. Step over once and call debug variables again. Keep tool calls compact, no prose."
Enter
Sleep 160s
Screenshot capture.png

Ctrl+C
Sleep 500ms
