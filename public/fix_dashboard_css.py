import re

file_path = '/root/saas-manager/public/dashboard.html'
with open(file_path, 'r') as f:
    content = f.read()

# Fix Inputs
content = content.replace('bg-slate-50">', 'bg-slate-50 dark:bg-slate-900/50 dark:text-white">')

# Fix duplicated dark:text-slate-400 dark:text-slate-500
content = content.replace('dark:text-slate-400 dark:text-slate-500', 'dark:text-slate-400')

# Fix duplicated dark:hover:bg-slate-800 dark:bg-slate-800
content = content.replace('dark:hover:bg-slate-800 dark:bg-slate-800', 'dark:hover:bg-slate-800')

# Also for some buttons that got extra classes:
# "hover:bg-slate-100 dark:hover:bg-slate-800 dark:bg-slate-800"
# That's fixed by the above.

with open(file_path, 'w') as f:
    f.write(content)
print("Fixes applied.")
