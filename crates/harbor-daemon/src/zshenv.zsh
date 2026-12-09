# ShellHarbor shell integration for zsh, loaded via ZDOTDIR by shells the daemon starts.
# Restores the user's ZDOTDIR first, so zsh then reads the user's own startup files as usual,
# and reports the current directory to the terminal (OSC 7) before every prompt.
if [[ -n "${SHELLHARBOR_ZDOTDIR+x}" ]]; then
  ZDOTDIR=$SHELLHARBOR_ZDOTDIR
  unset SHELLHARBOR_ZDOTDIR
else
  unset ZDOTDIR
fi
{
  [[ -r "${ZDOTDIR-$HOME}/.zshenv" ]] && builtin source "${ZDOTDIR-$HOME}/.zshenv"
} always {
  if [[ -o interactive ]]; then
    # Same encoding as Apple's /etc/zshrc_Apple_Terminal.
    __shellharbor_osc7() {
      local url_path='' i ch hexch
      {
        local LC_CTYPE=C LC_COLLATE=C LC_ALL= LANG=
        for ((i = 1; i <= ${#PWD}; ++i)); do
          ch="$PWD[i]"
          if [[ "$ch" =~ [/._~A-Za-z0-9-] ]]; then
            url_path+="$ch"
          else
            printf -v hexch "%02X" "'$ch"
            url_path+="%${hexch: -2:2}"
          fi
        done
      }
      printf '\e]7;%s\a' "file://$HOST$url_path"
    }
    typeset -ag precmd_functions
    precmd_functions+=(__shellharbor_osc7)
  fi
}
